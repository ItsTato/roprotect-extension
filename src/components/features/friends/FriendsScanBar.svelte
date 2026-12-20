<script lang="ts">
	import { Tween } from 'svelte/motion';
	import { cubicOut } from 'svelte/easing';
	import { _ } from 'svelte-i18n';
	import ScanBarDisplay from '../scan/ScanBarDisplay.svelte';
	import type { FriendScanListKind, ScanCategory } from '@/lib/services/rotector/scan-jobs';
	import {
		friendsScanState,
		joinFriendsScan,
		restartFriendsScan
	} from '@/lib/services/rotector/friends-scan-manager';

	interface Props {
		userId: string;
		isOwnFriends?: boolean;
		listKind?: FriendScanListKind;
	}

	let { userId, isOwnFriends = true, listKind = 'friends' }: Props = $props();

	const EMPTY_COUNTS: ReadonlyMap<ScanCategory, number> = new Map();
	const progress = new Tween(0, { duration: 600, easing: cubicOut });

	// The scan itself lives in the shared manager, so a panel that mounts while
	// another page or tab is already scanning simply replays the current state.
	const state = $derived(
		$friendsScanState.userId === userId && $friendsScanState.listKind === listKind
			? $friendsScanState
			: null
	);
	const phase = $derived(state?.phase ?? 'scanning');
	const counts = $derived(state?.counts ?? EMPTY_COUNTS);
	const providerDetail = $derived(state?.detail ?? null);

	$effect(() => {
		return joinFriendsScan(userId, isOwnFriends, listKind);
	});

	let initializedScope: string | null = null;
	$effect(() => {
		const current = $friendsScanState;
		if (current.userId !== userId || current.listKind !== listKind) return;

		const scope = `${current.listKind}:${userId}`;
		if (initializedScope !== scope) {
			initializedScope = scope;
			void progress.set(current.percent, { duration: 0 });
			return;
		}
		void progress.set(current.percent);
	});

	function retry() {
		restartFriendsScan(userId, isOwnFriends, listKind);
	}
</script>

<span class="rotector-friends-scan-bar" aria-label={$_('friends_scan_title')} role="group">
	<ScanBarDisplay {counts} onRetry={retry} {phase} progress={progress.current} {providerDetail} />
</span>
