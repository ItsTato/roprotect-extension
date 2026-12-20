<script lang="ts">
	import { Tween } from 'svelte/motion';
	import { cubicOut } from 'svelte/easing';
	import { createAbortableBatch } from '@/lib/utils/api/abortable-batch';
	import { logger } from '@/lib/utils/logging/logger';
	import type {
		ScanCategory,
		ScanCounts,
		ScanProgressCallback,
		ScanProgressDetail
	} from '@/lib/services/rotector/scan-jobs';
	import ScanBarDisplay from './ScanBarDisplay.svelte';

	interface Props {
		scan: (onProgress: ScanProgressCallback, signal: AbortSignal) => Promise<ScanCounts>;
		label: string;
	}

	let { scan, label }: Props = $props();

	let phase = $state<'scanning' | 'complete' | 'error'>('scanning');
	const progress = new Tween(0, { duration: 600, easing: cubicOut });
	let counts = $state.raw<Map<ScanCategory, number>>(new Map());
	let providerDetail = $state<ScanProgressDetail | null>(null);
	const scanBatch = createAbortableBatch();

	$effect(() => {
		void startScan();
		return () => scanBatch.abort();
	});

	async function startScan() {
		const signal = scanBatch.nextSignal();

		phase = 'scanning';
		void progress.set(0, { duration: 0 });
		counts = new Map();
		providerDetail = null;

		try {
			const result = await scan((pct, detail) => {
				void progress.set(pct);
				if (detail) providerDetail = detail;
			}, signal);
			counts = new Map(result);
			await progress.set(100);
			if (signal.aborted) return;
			phase = 'complete';
		} catch (error) {
			if (error instanceof DOMException && error.name === 'AbortError') return;
			logger.error(`Scan failed (${label})`, error);
			phase = 'error';
		}
	}
</script>

<ScanBarDisplay
	{counts}
	onRetry={() => void startScan()}
	{phase}
	progress={progress.current}
	{providerDetail}
/>
