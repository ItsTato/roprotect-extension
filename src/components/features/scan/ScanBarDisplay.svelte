<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { getAssetUrl } from '@/lib/utils/assets';
	import StatusIcon from '@/components/icons/StatusIcon.svelte';
	import type { ScanCategory, ScanProgressDetail } from '@/lib/services/rotector/scan-jobs';
	import {
		SCAN_CATEGORY_PRESENTATION,
		SCAN_SEVERITY_ORDER
	} from '@/lib/utils/status/scan-category';

	interface Props {
		phase: 'scanning' | 'complete' | 'error';
		progress: number;
		counts: ReadonlyMap<ScanCategory, number>;
		providerDetail: ScanProgressDetail | null;
		onRetry: () => void;
	}

	let { phase, progress, counts, providerDetail, onRetry }: Props = $props();

	const totalCount = $derived.by(() =>
		SCAN_SEVERITY_ORDER.reduce((sum, key) => sum + (counts.get(key) ?? 0), 0)
	);
	const integrationCount = $derived(counts.get('integration') ?? 0);
</script>

{#if phase === 'scanning'}
	<span class="rotector-scan-progress-wrapper">
		<img alt="" height="14" src={getAssetUrl('/icon/16.png')} width="14" />
		<span
			class="rotector-scan-progress"
			aria-label={$_('scan_progress_aria')}
			aria-valuemax="100"
			aria-valuemin="0"
			aria-valuenow={Math.round(progress)}
			role="progressbar"
		>
			<span style:width="{Math.round(progress)}%" class="rotector-scan-progress-fill"></span>
		</span>
		<span class="rotector-scan-progress-text">{Math.round(progress)}%</span>
		{#if providerDetail && providerDetail.providers.length > 0}
			<span class="rotector-scan-progress-detail" aria-hidden="true">
				{#each providerDetail.providers as p (p.apiId)}
					<span class="rotector-scan-provider-chip" title={p.apiName}>
						{#if p.logoUrl}
							<img
								class="rotector-scan-provider-logo"
								alt=""
								height="14"
								onerror={(event) => {
									const img = event.currentTarget as HTMLImageElement;
									// Dedicated readout asset missing (e.g. not shipped yet):
									// fall back to the provider's own logo once.
									if (p.fallbackLogoUrl && img.src !== p.fallbackLogoUrl) {
										img.src = p.fallbackLogoUrl;
									}
								}}
								src={p.logoUrl}
								width="14"
							/>
						{/if}
						{`${String(p.resolved)}/${String(providerDetail.total)}`}
					</span>
				{/each}
			</span>
		{/if}
	</span>
{:else if phase === 'complete'}
	<span class="rotector-scan-results">
		<img alt="" height="14" src={getAssetUrl('/icon/16.png')} width="14" />
		{#if totalCount === 0 && integrationCount === 0}
			<span class="rotector-scan-chip rotector-scan-chip-empty">
				{$_('scan_complete_empty')}
			</span>
		{:else}
			<span class="rotector-scan-bar">
				{#each SCAN_SEVERITY_ORDER as key (key)}
					{@const count = counts.get(key) ?? 0}
					{#if count > 0}
						<span
							style:background-color={SCAN_CATEGORY_PRESENTATION[key].color}
							style:width="{(count / totalCount) * 100}%"
							class="rotector-scan-segment"
						></span>
					{/if}
				{/each}
			</span>
			<span class="rotector-scan-chips" aria-label={$_('scan_summary_aria')} role="group">
				{#each SCAN_SEVERITY_ORDER as key (key)}
					{@const count = counts.get(key) ?? 0}
					{@const presentation = SCAN_CATEGORY_PRESENTATION[key]}
					{#if count > 0}
						<span
							style:color={presentation.color}
							class="rotector-scan-chip"
							aria-label={$_('scan_chip_aria', {
								values: { count, label: $_(presentation.labelKey) }
							})}
							title={$_(presentation.labelKey)}
						>
							<StatusIcon
								name={presentation.icon}
								color={presentation.color}
								size={13}
								strokeWidth={2.5}
							/>
							{count}
						</span>
					{/if}
				{/each}
				{#if integrationCount > 0}
					<span
						style:color={SCAN_CATEGORY_PRESENTATION.integration.color}
						class="rotector-scan-chip rotector-scan-chip-integration"
						aria-label={$_('scan_chip_aria', {
							values: {
								count: integrationCount,
								label: $_('tooltip_status_integration')
							}
						})}
						title={$_('tooltip_status_integration')}
					>
						<StatusIcon
							name={SCAN_CATEGORY_PRESENTATION.integration.icon}
							color={SCAN_CATEGORY_PRESENTATION.integration.color}
							size={13}
							strokeWidth={2.5}
						/>
						{integrationCount}
					</span>
				{/if}
			</span>
		{/if}
	</span>
{:else if phase === 'error'}
	<span class="rotector-scan-error" role="alert">
		{$_('scan_error_retry')}
		<button class="rotector-scan-retry" onclick={onRetry} type="button">
			{$_('scan_error_retry_action')}
		</button>
	</span>
{/if}
