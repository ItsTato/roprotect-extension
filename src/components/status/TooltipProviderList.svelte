<script lang="ts">
	import { _ } from 'svelte-i18n';
	import StatusIcon from '@/components/icons/StatusIcon.svelte';
	import LoadingSpinner from '@/components/ui/LoadingSpinner.svelte';
	import type { UserStatus, GroupStatus } from '@/lib/types/api';
	import type { CombinedStatus, CustomApiResult } from '@/lib/types/custom-api';
	import { getStatusConfig } from '@/lib/utils/status/status-config';
	import { formatViolationReasons } from '@/lib/utils/status/violation-formatter';
	import { isProviderFlaggedResult } from '@/lib/utils/status/status-utils';
	import { extractErrorMessage } from '@/lib/utils/dom/sanitizer';

	interface ProviderTab {
		id: string;
		name: string;
		loading: boolean;
		error: boolean;
		noData: boolean;
		landscapeImageDataUrl: string | undefined;
	}

	interface Props {
		tabs: ProviderTab[];
		userStatus: CombinedStatus | null | undefined;
		entityType: 'user' | 'group';
	}

	let { tabs, userStatus, entityType }: Props = $props();

	type EntityStatus = UserStatus | GroupStatus;

	interface PreviewReason {
		typeName: string;
		confidence: number;
		message?: string | undefined;
		evidence: { content: string }[];
	}

	interface PreviewProvider {
		id: string;
		name: string;
		image: string | undefined;
		loading: boolean;
		flagged: boolean;
		iconName: ReturnType<typeof getStatusConfig>['iconName'];
		iconColor: string;
		statusText: string;
		statusTextClass: string;
		categoryLabel: string | null;
		reasons: PreviewReason[];
	}

	function getReasons(result: CustomApiResult<EntityStatus> | undefined): PreviewReason[] {
		const data = result?.data;
		if (!data) return [];
		return formatViolationReasons(data.reasons).map((reason) => ({
			typeName: reason.typeName,
			confidence: reason.confidence,
			message: reason.message,
			evidence: (reason.evidence ?? []).map((entry) => ({ content: entry.content }))
		}));
	}

	const providers = $derived.by((): PreviewProvider[] => {
		return tabs.map((tab) => {
			const result = userStatus?.get(tab.id);
			const loading = result?.loading ?? tab.loading;
			const data = result?.data;
			const flagged = isProviderFlaggedResult(result);
			const config = loading
				? getStatusConfig(null, null, true, null, entityType)
				: data
					? getStatusConfig(data, null, false, null, entityType)
					: getStatusConfig(null, null, false, result?.error ?? null, entityType);
			const statusText =
				result?.error && !data ? extractErrorMessage(result.error) : config.textContent;

			return {
				id: tab.id,
				name: tab.name,
				image: tab.landscapeImageDataUrl,
				loading,
				flagged,
				iconName: config.iconName,
				iconColor: config.iconColor,
				statusText,
				statusTextClass: config.textClass,
				categoryLabel: config.categoryLabel,
				reasons: flagged ? getReasons(result) : []
			};
		});
	});
</script>

<div class="tooltip-provider-preview" aria-label={$_('tooltip_providers_aria')}>
	{#each providers as provider (provider.id)}
		<section
			class="tooltip-provider-preview-row"
			class:tooltip-provider-preview-row-flagged={provider.flagged}
		>
			<div class="tooltip-provider-preview-header">
				<div class="tooltip-provider-preview-identity">
					{#if provider.image}
						<img
							class="tooltip-provider-preview-logo"
							alt={provider.name}
							onerror={(event) => {
								const img = event.currentTarget as HTMLImageElement;
								img.style.display = 'none';
								const fallback = img.nextElementSibling;
								if (fallback instanceof HTMLElement) fallback.style.display = 'inline';
							}}
							src={provider.image}
						/>
						<span class="tooltip-provider-preview-name tooltip-provider-preview-name-fallback">
							{provider.name}
						</span>
					{:else}
						<span class="tooltip-provider-preview-name">{provider.name}</span>
					{/if}
				</div>
				<span
					class="tooltip-provider-preview-status"
					class:tooltip-provider-preview-status-flagged={provider.flagged}
					title={provider.loading ? $_('tooltip_loading') : provider.statusText}
				>
					{#if provider.loading}
						<LoadingSpinner size="small" />
					{:else}
						<StatusIcon
							name={provider.iconName}
							color={provider.iconColor}
							size={13}
							strokeWidth={2.5}
						/>
					{/if}
					<span class={`tooltip-provider-preview-status-text ${provider.statusTextClass}`}>
						{provider.loading ? $_('tooltip_loading') : provider.statusText}
					</span>
					{#if provider.categoryLabel}
						<span class="tooltip-provider-preview-category">· {provider.categoryLabel}</span>
					{/if}
				</span>
			</div>

			{#if provider.reasons.length > 0}
				<div class="tooltip-provider-preview-reasons">
					{#each provider.reasons as reason (reason.typeName)}
						<div class="tooltip-provider-preview-reason">
							<div class="tooltip-provider-preview-reason-head">
								{reason.typeName} ({reason.confidence}%)
							</div>
							{#if reason.message}
								<div class="tooltip-provider-preview-reason-message">
									{reason.message}
								</div>
							{/if}
							{#if reason.evidence.length > 0}
								<div class="tooltip-provider-preview-evidence">
									{#each reason.evidence as evidence, index (index)}
										<span class="tooltip-provider-preview-evidence-item">
											{evidence.content}
										</span>
									{/each}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		</section>
	{/each}
</div>
