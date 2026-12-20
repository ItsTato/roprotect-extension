<script lang="ts">
	import { get } from 'svelte/store';
	import { mount, unmount } from 'svelte';
	import { waitForElement } from '@/lib/utils/dom/element-waiter';
	import { COMPONENT_CLASSES, PAGE_TYPES } from '@/lib/types/constants';
	import { FRIENDS_SELECTORS } from '@/lib/controllers/selectors/friends';
	import { getLoggedInUserId } from '@/lib/utils/client-id';
	import {
		getFriendsListTab,
		normalizePathname,
		type FriendsListTab
	} from '@/lib/utils/dom/page-detection';
	import { extractIdFromUrl } from '@/lib/utils/dom/sanitizer';
	import { friendsScanStore, selectedFriendsCategory } from '@/lib/stores/friends-scan';
	import type { FriendScanListKind } from '@/lib/services/rotector/scan-jobs';
	import UserListManager from '../lists/UserListManager.svelte';
	import FriendsScanBar from './FriendsScanBar.svelte';
	import FriendsTagFilters from './FriendsTagFilters.svelte';
	import FriendsFilteredView from './FriendsFilteredView.svelte';

	interface Props {
		onMount?: (cleanup: () => void) => void;
	}

	let { onMount }: Props = $props();

	let showFriendsList = $state(false);
	let currentTab = $state<FriendsListTab>(getFriendsListTab());
	let scanBarContainer: HTMLElement | null = null;
	let scanBarCleanup: (() => void) | null = null;
	let scanBarSetupInFlight = false;
	let scanGeneration = 0;
	let syntheticChipRow: HTMLElement | null = null;
	let tagFiltersHost: HTMLElement | null = null;
	let tagFiltersComponent: ReturnType<typeof mount> | null = null;
	let filteredHost: HTMLElement | null = null;
	let filteredComponent: ReturnType<typeof mount> | null = null;
	let hiddenNativeElements: HTMLElement[] = [];
	let requestFilterObserver: MutationObserver | null = null;
	let requestFilterList: HTMLElement | null = null;
	const hiddenRequestCards: HTMLElement[] = [];

	$effect(() => {
		void waitForElement(FRIENDS_SELECTORS.CONTAINER).then((r) => {
			if (r.success) showFriendsList = true;
		});
		handleHashChange();
		onMount?.(cleanup);

		globalThis.addEventListener('hashchange', handleHashChange);
		// Roblox can swap the active list tab without a hashchange event firing.
		const tabPoll = setInterval(handleHashChange, 500);

		return () => {
			clearInterval(tabPoll);
			globalThis.removeEventListener('hashchange', handleHashChange);
			cleanup();
		};
	});

	// Selecting a tag swaps the native page list for a grid of the matching
	// friends, leaving Roblox's own cards and pager hidden underneath. On the
	// Requests tab the native cards are filtered in place so their Accept/Ignore
	// buttons keep working. Clearing the tag restores the native view untouched.
	$effect(() => {
		const category = $selectedFriendsCategory;
		void $friendsScanStore;
		if (category === null) {
			clearFilteredView();
			clearRequestFilter();
			return;
		}
		if (!showFriendsList) return;
		if (currentTab === 'requests') {
			clearFilteredView();
			applyRequestFilter();
		} else if (currentTab === 'friends') {
			clearRequestFilter();
			setupFilteredView();
		} else {
			clearFilteredView();
			clearRequestFilter();
		}
	});

	function isFilterTab(tab: FriendsListTab): tab is 'friends' | 'requests' {
		return tab === 'friends' || tab === 'requests';
	}

	function toListKind(tab: 'friends' | 'requests'): FriendScanListKind {
		return tab;
	}

	function handleHashChange() {
		const tab = getFriendsListTab();
		const detached =
			scanBarContainer !== null &&
			(!scanBarContainer.isConnected || scanBarContainer.dataset['tab'] !== tab);
		const needsSetup =
			isFilterTab(tab) && (!scanBarContainer || !scanBarContainer.isConnected || detached);
		if (tab === currentTab && (scanBarSetupInFlight || !needsSetup)) return;

		if (tab !== currentTab) {
			currentTab = tab;
			selectedFriendsCategory.set(null);
		}
		cleanupScanBar();
		if (isFilterTab(tab)) {
			void setupScanBar(tab);
		}
	}

	function getUserIdFromUrl(): string | null {
		const pathname = normalizePathname(globalThis.location.pathname);
		const userId = extractIdFromUrl(pathname, /\/users\/(\d+)\/friends/);
		if (userId) return userId;
		if (pathname === '/users/friends' || pathname === '/users/friends/') {
			return getLoggedInUserId();
		}
		return null;
	}

	async function setupScanBar(tab: 'friends' | 'requests') {
		if (!isFilterTab(tab)) return;
		if (scanBarContainer || scanBarSetupInFlight) return;

		const userId = getUserIdFromUrl();
		if (!userId) return;

		scanBarSetupInFlight = true;
		const generation = scanGeneration;
		try {
			const headerResult = await waitForElement('.friends-content .container-header');
			if (!headerResult.success || generation !== scanGeneration) return;
			if (getFriendsListTab() !== tab) return;

			const header = headerResult.element;

			const container = document.createElement('span');
			container.className = COMPONENT_CLASSES.FRIENDS_SCAN_HOST;
			container.dataset['tab'] = tab;

			// Prefer Roblox's chip filter row so the trigger lines up with the
			// friends-page filters; fall back to the search field wrapper on
			// third-party reshuffles (Roseal) that move the header around.
			const chipFilters = await resolveChipFiltersRow(header);
			if (generation !== scanGeneration) return;
			if (getFriendsListTab() !== tab) return;
			if (!header.isConnected) return;

			if (chipFilters) {
				chipFilters.insertBefore(container, chipFilters.firstElementChild);
				mountTagFilters(chipFilters);
			} else {
				// Roseal restructures the header, so resolve the search field's own
				// wrapper first and only fall back to the filter block when it is absent.
				const searchField =
					header.querySelector('input[type="search"]') ??
					header.querySelector('.friends-filter input') ??
					header.querySelector('input:not([type="hidden"])');
				const searchBar =
					searchField?.closest('.friends-filter, .search-bar, .input-group, form, div') ??
					header.querySelector('.friends-filter') ??
					header.querySelector('.friends-left');
				if (!searchBar?.parentNode) return;
				searchBar.parentNode.insertBefore(container, searchBar);
				mountTagFilters(searchBar.parentNode as Element, container);
			}
			scanBarContainer = container;

			const component = mount(FriendsScanBar, {
				target: container,
				props: {
					userId,
					isOwnFriends: userId === getLoggedInUserId(),
					listKind: toListKind(tab)
				}
			});

			scanBarCleanup = () => {
				void unmount(component);
			};
		} finally {
			if (generation === scanGeneration) {
				scanBarSetupInFlight = false;
			}
		}
	}

	// Roblox only renders its All/Trusted chip row when the current user is
	// looking at their own friends list (and the trusted-friends hub is on).
	// Other views (another user's list, Requests) have no row at all, so recreate
	// the chip row with Roblox's own class so the bar and tag chips inherit the
	// native column layout, gap and margins.
	async function resolveChipFiltersRow(header: Element): Promise<Element | null> {
		const nativeRow = header.querySelector<HTMLElement>('.chip-filters-container');
		if (nativeRow) return nativeRow;

		// The header exists before Roblox renders its chip row, so give React
		// the same window the previous implementation did before deciding the
		// row will never appear. Appending too early means React replaces the
		// header contents and our trigger never shows up.
		const chipResult = await waitForElement('.friends-content .chip-filters-container', {
			maxRetries: 8,
			baseDelay: 100,
			maxDelay: 400
		});
		if (chipResult.success) return chipResult.element;

		// Roseal splits the header into left/right columns; keep using its
		// search-field fallback rather than appending into a reshuffled header.
		if (header.querySelector('.friends-left, .friends-right')) return null;

		const row = document.createElement('div');
		row.className = 'chip-filters-container rotector-friends-chip-row';
		header.append(row);
		syntheticChipRow = row;
		return row;
	}

	function mountTagFilters(parent: Element, after?: Element) {
		if (tagFiltersHost) return;

		const host = document.createElement('span');
		host.className = COMPONENT_CLASSES.FRIENDS_TAG_FILTERS_HOST;

		if (after) {
			after.after(host);
		} else {
			parent.append(host);
		}

		tagFiltersHost = host;
		tagFiltersComponent = mount(FriendsTagFilters, { target: host });
	}

	function unmountTagFilters() {
		if (tagFiltersComponent) {
			void unmount(tagFiltersComponent);
			tagFiltersComponent = null;
		}
		if (tagFiltersHost) {
			tagFiltersHost.remove();
			tagFiltersHost = null;
		}
	}

	// Hides Roblox's card list and pager without removing them, so the React
	// tree stays intact and clearing the filter restores the exact same view.
	function setupFilteredView() {
		if (filteredHost) return;

		const nativeList = document.querySelector<HTMLElement>(
			`.friends-content ${FRIENDS_SELECTORS.CONTAINER}`
		);
		if (!nativeList) return;

		const content = nativeList.closest('.friends-content');
		const scope = content?.parentElement ?? nativeList.parentElement;
		if (!scope) return;

		hiddenNativeElements = [];
		for (const element of [nativeList, ...scope.querySelectorAll<HTMLElement>('.pager-holder')]) {
			if (element.hidden) continue;
			element.hidden = true;
			hiddenNativeElements.push(element);
		}

		const host = document.createElement('div');
		host.className = 'rotector-friends-filtered-host';
		nativeList.after(host);
		filteredHost = host;
		filteredComponent = mount(FriendsFilteredView, { target: host });
	}

	function clearFilteredView() {
		if (filteredComponent) {
			void unmount(filteredComponent);
			filteredComponent = null;
		}
		if (filteredHost) {
			filteredHost.remove();
			filteredHost = null;
		}
		for (const element of hiddenNativeElements) {
			element.hidden = false;
		}
		hiddenNativeElements = [];
	}

	function extractCardUserId(card: Element): string | null {
		const link = card.querySelector(FRIENDS_SELECTORS.PROFILE_LINK);
		const href = link?.getAttribute('href');
		if (!href) return null;
		return extractIdFromUrl(href, /\/users\/(\d+)/);
	}

	// Filters native request cards in place, preserving their Ignore/Accept
	// buttons. Newly rendered cards are picked up through the observer.
	function applyRequestFilter() {
		const category = get(selectedFriendsCategory);
		if (category === null) {
			clearRequestFilter();
			return;
		}

		const list = document.querySelector<HTMLElement>(
			`.friends-content ${FRIENDS_SELECTORS.CONTAINER}`
		);
		if (!list) return;

		const scan = get(friendsScanStore);
		for (const card of list.querySelectorAll<HTMLElement>(FRIENDS_SELECTORS.CARD.CONTAINER)) {
			const userId = extractCardUserId(card);
			const matches = userId !== null && scan.categories.get(userId) === category;
			const hiddenIndex = hiddenRequestCards.indexOf(card);
			if (matches) {
				if (hiddenIndex !== -1) {
					hiddenRequestCards.splice(hiddenIndex, 1);
					card.hidden = false;
				}
			} else {
				if (hiddenIndex === -1) hiddenRequestCards.push(card);
				card.hidden = true;
			}
		}

		if (requestFilterList !== list) {
			requestFilterObserver?.disconnect();
			requestFilterObserver = new MutationObserver(() => {
				applyRequestFilter();
			});
			requestFilterObserver.observe(list, { childList: true, subtree: true });
			requestFilterList = list;
		}
	}

	function clearRequestFilter() {
		requestFilterObserver?.disconnect();
		requestFilterObserver = null;
		requestFilterList = null;
		for (const card of hiddenRequestCards) {
			card.hidden = false;
		}
		hiddenRequestCards.length = 0;
	}

	function cleanupScanBar() {
		scanGeneration += 1;
		scanBarSetupInFlight = false;
		if (scanBarCleanup) {
			scanBarCleanup();
			scanBarCleanup = null;
		}
		if (scanBarContainer) {
			scanBarContainer.remove();
			scanBarContainer = null;
		}
		unmountTagFilters();
		if (syntheticChipRow) {
			syntheticChipRow.remove();
			syntheticChipRow = null;
		}
		clearFilteredView();
		clearRequestFilter();
	}

	function cleanup() {
		cleanupScanBar();
		showFriendsList = false;
	}
</script>

{#if showFriendsList}
	<UserListManager pageType={PAGE_TYPES.FRIENDS_LIST} />
{/if}
