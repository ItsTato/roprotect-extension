<script lang="ts">
	import { onDestroy } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import {
		getUserOutfits,
		THUMBNAIL_RETRY_DELAY,
		VIEWER_ITEMS_PER_PAGE
	} from '@/lib/services/roblox/api';
	import { retryPendingOutfitThumbnails } from '@/lib/services/roblox/outfit-thumbnail-retry';
	import { asApiError, type ApiError } from '@/lib/utils/api/api-error';
	import { logger } from '@/lib/utils/logging/logger';
	import { CircleAlert, Shirt } from '@lucide/svelte';
	import AppLogo from '../../ui/AppLogo.svelte';
	import Modal from '../../ui/Modal.svelte';
	import OutfitStack from './OutfitStack.svelte';
	import Outfit3DPanel from './Outfit3DPanel.svelte';
	import OutfitPaginator from './OutfitPaginator.svelte';
	import type { OutfitWithThumbnail } from '@/lib/types/api';
	import type { FlaggedOutfitInfo } from '@/lib/utils/status/violation-formatter';

	// Roblox rate limits avatar.outfits without always sending Retry-After, so treat a bare
	// 429 as a 30s wait and never trust a header that would hold the modal hostage for minutes
	const RATE_LIMIT_FALLBACK_COOLDOWN = 30;
	const RATE_LIMIT_MAX_COOLDOWN = 120;

	// Hard stop for the wardrobe walk. Roblox normally ends the chain with a null
	// pagination token, but a repeated or malformed token would otherwise page forever
	// and keep allocating outfit records for the lifetime of the tab.
	const MAX_OUTFIT_PAGES = 1000;

	interface Props {
		userId: string;
		flaggedOutfits: FlaggedOutfitInfo[];
		onClose: () => void;
	}

	let { userId, flaggedOutfits, onClose }: Props = $props();

	let allOutfits = $state<OutfitWithThumbnail[]>([]);
	let isLoading = $state(false);
	let hasError = $state(false);
	let currentPage = $state(1);
	let hasLoadedOnce = $state(false);
	let selectedOutfit = $state<OutfitWithThumbnail | null>(null);
	let loadedCount = $state(0);
	let rateLimitSeconds = $state(0);
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	// Read through a helper so TS control-flow narrowing does not treat a flag
	// mutated by onDestroy during awaits as always false.
	const isDestroyed = (): boolean => destroyed;

	const flagInfoById = $derived.by(() => {
		const lookup = new SvelteMap<string, FlaggedOutfitInfo>();
		for (const info of flaggedOutfits) {
			if (info.outfitId !== null) lookup.set(info.outfitId, info);
		}
		return lookup;
	});

	const flagInfoByLowerName = $derived.by(() => {
		const lookup = new SvelteMap<string, FlaggedOutfitInfo>();
		for (const info of flaggedOutfits) {
			if (info.outfitId === null) lookup.set(info.name.toLowerCase(), info);
		}
		return lookup;
	});

	function getFlagInfoById(id: number): FlaggedOutfitInfo | null {
		return flagInfoById.get(String(id)) ?? null;
	}

	function getFlagInfoByName(name: string): FlaggedOutfitInfo | null {
		return flagInfoByLowerName.get(name.toLowerCase()) ?? null;
	}

	const selectedFlagInfo = $derived(
		selectedOutfit
			? (getFlagInfoById(selectedOutfit.id) ?? getFlagInfoByName(selectedOutfit.name))
			: null
	);

	// Group by (name, id-flag) so an ID-flagged outfit never collapses into a same-named unflagged sibling
	const groupedOutfits = $derived.by(() => {
		const groups: Record<
			string,
			{ name: string; outfits: OutfitWithThumbnail[]; flagInfo: FlaggedOutfitInfo | null }
		> = {};

		for (const outfit of allOutfits) {
			const idFlag = getFlagInfoById(outfit.id);
			const groupKey = `${outfit.name}\u0000${idFlag?.outfitId ?? ''}`;
			const existing = groups[groupKey];
			if (existing) {
				existing.outfits.push(outfit);
			} else {
				groups[groupKey] = {
					name: outfit.name,
					outfits: [outfit],
					flagInfo: idFlag ?? getFlagInfoByName(outfit.name)
				};
			}
		}

		const entries = Object.entries(groups);
		entries.sort(([, a], [, b]) => {
			const aFlagged = a.flagInfo !== null;
			const bFlagged = b.flagInfo !== null;
			if (aFlagged && !bFlagged) return -1;
			if (!aFlagged && bFlagged) return 1;
			return a.name.localeCompare(b.name);
		});

		return entries;
	});

	const totalPages = $derived(Math.ceil(groupedOutfits.length / VIEWER_ITEMS_PER_PAGE));
	const canGoBack = $derived(currentPage > 1);
	const canGoForward = $derived(currentPage < totalPages);
	const showPagination = $derived(totalPages > 1);

	const paginatedGroups = $derived.by(() => {
		const start = (currentPage - 1) * VIEWER_ITEMS_PER_PAGE;
		const end = start + VIEWER_ITEMS_PER_PAGE;
		return groupedOutfits.slice(start, end);
	});

	$effect(() => {
		if (!hasLoadedOnce && !isLoading) {
			void loadAllOutfits();
		}
	});

	$effect(() => {
		if (selectedOutfit !== null) return;
		const firstOutfit = groupedOutfits[0]?.[1].outfits[0];
		if (firstOutfit) selectedOutfit = firstOutfit;
	});

	$effect(() => {
		if (!allOutfits.some((o) => o.thumbnailState === 'pending')) return;
		const id = setTimeout(() => {
			void (async () => {
				const snapshot = allOutfits;
				const updated = await retryPendingOutfitThumbnails(snapshot, userId);
				if (allOutfits === snapshot) allOutfits = updated;
			})();
		}, THUMBNAIL_RETRY_DELAY);
		return () => clearTimeout(id);
	});

	// Counts the rate-limit cooldown down so the retry button re-enables itself
	$effect(() => {
		if (rateLimitSeconds <= 0) return;
		const id = setInterval(() => {
			rateLimitSeconds = Math.max(0, rateLimitSeconds - 1);
		}, 1000);
		return () => clearInterval(id);
	});

	// Roblox omits Retry-After on some 429s, so fall back to a conservative wait rather than
	// letting the user hammer the endpoint again immediately
	function resolveRateLimitSeconds(err: ApiError): number {
		if (typeof err.rateLimitReset === 'number') {
			const seconds = Math.ceil(err.rateLimitReset - Date.now() / 1000);
			if (seconds > 0) return Math.min(seconds, RATE_LIMIT_MAX_COOLDOWN);
		}
		return RATE_LIMIT_FALLBACK_COOLDOWN;
	}

	// Pages through every outfit in sequence so subsequent grouping and pagination operates on the full set
	async function loadAllOutfits() {
		if (rateLimitSeconds > 0) return;

		isLoading = true;
		hasError = false;
		loadedCount = 0;
		rateLimitSeconds = 0;

		try {
			const collected: OutfitWithThumbnail[] = [];
			const seenCursors = new SvelteSet<string>();
			let page = 1;
			let hasMore = true;

			while (hasMore && !isDestroyed()) {
				const result = await getUserOutfits(userId, page, VIEWER_ITEMS_PER_PAGE);
				if (isDestroyed()) return;
				collected.push(...result.outfits);
				loadedCount = collected.length;

				if (result.nextCursor !== null) {
					// A repeated pagination token means the API is not advancing; stop instead of
					// appending the same page forever.
					if (seenCursors.has(result.nextCursor)) {
						logger.warn('Outfit pagination cursor repeated; stopping wardrobe walk', {
							page,
							total: collected.length
						});
						break;
					}
					seenCursors.add(result.nextCursor);
				}

				hasMore = result.hasNextPage;
				if (hasMore && page >= MAX_OUTFIT_PAGES) {
					logger.warn('Outfit wardrobe walk reached page cap', {
						page,
						total: collected.length
					});
					break;
				}
				page++;
			}

			if (isDestroyed()) return;
			allOutfits = collected;
			currentPage = 1;
			hasLoadedOnce = true;
			logger.debug('Loaded all outfits for viewer', { total: allOutfits.length });
		} catch (error) {
			if (isDestroyed()) return;
			hasError = true;
			hasLoadedOnce = true;
			const err = asApiError(error);
			if (err.status === 429) {
				rateLimitSeconds = resolveRateLimitSeconds(err);
				logger.warn('Outfit load rate limited by Roblox', {
					retryAfterSeconds: rateLimitSeconds
				});
			} else {
				logger.error('Failed to load outfits:', error);
			}
		} finally {
			if (!isDestroyed()) isLoading = false;
		}
	}

	function goToPage(page: number) {
		if (page < 1 || page > totalPages) return;
		currentPage = page;
	}

	function selectOutfit(outfit: OutfitWithThumbnail) {
		selectedOutfit = outfit;
	}
</script>

<Modal isOpen={true} {onClose} showStatusChip={false} size="wide" title={$_('outfit_viewer_title')}>
	{#snippet headerContent()}
		<div class="outfit-viewer-header-logo">
			<AppLogo />
		</div>
	{/snippet}

	<div class="outfit-viewer-two-panel">
		<div class="outfit-viewer-left-panel">
			{#if isLoading && allOutfits.length === 0}
				<div class="outfit-viewer-loading">
					<div class="outfit-viewer-progress">
						<div class="outfit-viewer-progress-bar">
							<div class="outfit-viewer-progress-fill"></div>
						</div>
						<span class="outfit-viewer-progress-text">
							{$_('outfit_viewer_loading_count', { values: { 0: loadedCount.toString() } })}
						</span>
					</div>
				</div>
			{:else if hasError}
				<div class="outfit-viewer-error">
					<CircleAlert size={20} />
					{#if rateLimitSeconds > 0}
						<span>{$_('outfit_viewer_error_rate_limited')}</span>
						<span class="outfit-viewer-error-cooldown">
							{$_('outfit_viewer_cooldown', { values: { 0: rateLimitSeconds.toString() } })}
						</span>
					{:else}
						<span>{$_('outfit_viewer_error')}</span>
					{/if}
					<button
						class="outfit-viewer-retry"
						disabled={rateLimitSeconds > 0}
						onclick={loadAllOutfits}
						type="button"
					>
						{$_('outfit_viewer_retry')}
					</button>
				</div>
			{:else if groupedOutfits.length === 0}
				<div class="outfit-viewer-empty">
					<Shirt size={28} />
					<span>{$_('outfit_viewer_empty')}</span>
				</div>
			{:else}
				{#if flaggedOutfits.length > 0}
					<p class="outfit-viewer-flagged-count">
						{$_('outfit_viewer_flagged_count', { values: { 0: flaggedOutfits.length.toString() } })}
					</p>
				{/if}

				<div class="outfit-viewer-grid">
					{#each paginatedGroups as [groupKey, group] (groupKey)}
						<OutfitStack
							flagInfo={group.flagInfo}
							onSelect={selectOutfit}
							outfits={group.outfits}
						/>
					{/each}
				</div>
			{/if}
		</div>

		<Outfit3DPanel flagInfo={selectedFlagInfo} outfit={selectedOutfit} />
	</div>

	{#snippet actions()}
		{#if showPagination}
			<div class="outfit-pagination-bar">
				<OutfitPaginator
					{canGoBack}
					{canGoForward}
					{currentPage}
					disabled={isLoading}
					iconSize={14}
					nextLabelKey="outfit_viewer_next_page"
					onChange={goToPage}
					pageInfoKey="outfit_viewer_page"
					prevLabelKey="outfit_viewer_prev_page"
				/>
			</div>
		{/if}
	{/snippet}
</Modal>
