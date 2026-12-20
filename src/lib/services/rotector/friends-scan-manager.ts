import { writable } from 'svelte/store';
import {
	beginFriendsScan,
	failFriendsScan,
	finishFriendsScan,
	recordFriendScanResult,
	resetFriendsScan,
	setFriendsScanFriendIds
} from '../../stores/friends-scan';
import { STORAGE_KEYS } from '../../types/constants';
import type { UserStatus } from '../../types/api';
import type { CombinedStatus, CustomApiResult } from '../../types/custom-api';
import { isAbortError } from '../../utils/abort';
import { logger } from '../../utils/logging/logger';
import type { ScanCategory } from '../../utils/status/scan-category';
import {
	getStorage,
	removeStorage,
	setStorage,
	setStorageMulti,
	subscribeStorageKey
} from '../../utils/storage';
import {
	scanFriendsForUser,
	type FriendScanListKind,
	type FriendScanResume,
	type ScanCounts,
	type ScanProgressDetail
} from './scan-jobs';

export type FriendsScanPhase = 'scanning' | 'complete' | 'error';

export interface FriendsScanState {
	userId: string | null;
	isOwnFriends: boolean;
	listKind: FriendScanListKind;
	phase: FriendsScanPhase;
	percent: number;
	detail: ScanProgressDetail | null;
	counts: ScanCounts;
}

// A scan is owned by this module, not by the component that happens to show it.
// Within one page the session is reused directly. Across page transitions that
// tear the content script down (and across tabs), progress is mirrored into
// storage and a later page either follows the live writer or resumes from its
// completed results instead of starting the lookup over.
export const friendsScanState = writable<FriendsScanState>({
	userId: null,
	isOwnFriends: false,
	listKind: 'friends',
	phase: 'scanning',
	percent: 0,
	detail: null,
	counts: new Map()
});

// Identifies this content-script instance in the shared scan record.
const WRITER_ID = Math.random().toString(36).slice(2);

// Navigation unmounts the old panel before the next one mounts. Give a new
// panel enough time to join before cancelling the work it was about to reuse.
const RELEASE_GRACE_MS = 5000;
// A completed scan stays resumable so opening the friends page afterwards
// shows the results instantly. Records older than this are discarded.
const RESUME_TTL_MS = 5 * 60 * 1000;
// How often the writer refreshes the liveness heartbeat.
const HEARTBEAT_MS = 1000;
// A follower that has not heard from the writer for this long takes over.
const FOLLOW_STALE_MS = 3000;
// Serializes progress writes; per-friend callbacks arrive far more often.
const PERSIST_INTERVAL_MS = 500;
const TAKEOVER_JITTER_MS = 150;

const STATE_KEY_PREFIX = `${STORAGE_KEYS.FRIENDS_SCAN_STATE}:`;
const HEARTBEAT_KEY_PREFIX = `${STORAGE_KEYS.FRIENDS_SCAN_STATE}-heartbeat:`;

type SerializedCombined = Array<[string, CustomApiResult<UserStatus>]>;

interface PersistedFriendResult {
	category: ScanCategory | null;
	fromIntegration: boolean;
	// Status payloads are only kept for flagged friends. Safe friends carry no
	// useful detail and would otherwise dominate the storage write.
	combined?: SerializedCombined;
}

interface PersistedScanDetail {
	total: number;
	providers: ScanProgressDetail['providers'];
}

interface PersistedFriendsScan {
	version: 1;
	userId: string;
	isOwnFriends: boolean;
	listKind: FriendScanListKind;
	phase: FriendsScanPhase;
	percent: number;
	detail: PersistedScanDetail | null;
	counts: Array<[ScanCategory, number]>;
	friendIds: string[];
	completed: Array<[string, PersistedFriendResult]>;
	writerId: string;
	updatedAt: number;
}

interface PersistedHeartbeat {
	writerId: string;
	updatedAt: number;
}

interface ScanSession {
	userId: string;
	isOwnFriends: boolean;
	listKind: FriendScanListKind;
	subscribers: number;
	controller: AbortController | null;
	releaseTimer: ReturnType<typeof setTimeout> | null;
	persistTimer: ReturnType<typeof setTimeout> | null;
	persistInFlight: boolean;
	persistPending: boolean;
	publishScheduled: boolean;
	followTimer: ReturnType<typeof setTimeout> | null;
	heartbeatTimer: ReturnType<typeof setInterval> | null;
	unsubscribeStorage: (() => void) | null;
	following: boolean;
	writerId: string;
	lastSeenAt: number;
	state: FriendsScanState;
	friendIds: string[];
	statuses: Map<string, CombinedStatus<UserStatus>>;
	buckets: Map<string, { category: ScanCategory | null; fromIntegration: boolean }>;
	completedIds: Set<string>;
	hydratedIds: Set<string>;
}

let session: ScanSession | null = null;

function stateKey(userId: string, listKind: FriendScanListKind): string {
	return `${STATE_KEY_PREFIX}${listKind}:${userId}`;
}

function heartbeatKey(userId: string, listKind: FriendScanListKind): string {
	return `${HEARTBEAT_KEY_PREFIX}${listKind}:${userId}`;
}

function isWriter(target: ScanSession): boolean {
	return !target.following && target.writerId === WRITER_ID;
}

function publish(target: ScanSession): void {
	if (session === target) friendsScanState.set(target.state);
}

// Provider callbacks arrive per user and per provider; coalesce bursts into a
// single store notification per microtask instead of re-rendering every step.
function schedulePublish(target: ScanSession): void {
	if (target.publishScheduled) return;
	target.publishScheduled = true;
	queueMicrotask(() => {
		target.publishScheduled = false;
		if (session === target) friendsScanState.set(target.state);
	});
}

function emptyState(
	userId: string | null,
	isOwnFriends = false,
	listKind: FriendScanListKind = 'friends'
): FriendsScanState {
	return {
		userId,
		isOwnFriends,
		listKind,
		phase: 'scanning',
		percent: 0,
		detail: null,
		counts: new Map()
	};
}

function serializeCombined(combined: CombinedStatus<UserStatus>): SerializedCombined {
	return [...combined.entries()].map(([apiId, result]) => {
		// Custom API logos may be large base64 data URLs; they are configuration,
		// not result data, and repeating them across every persisted friend bloats
		// both storage writes and memory. Extension URLs are cheap and kept.
		if (!result.landscapeImageDataUrl?.startsWith('data:')) return [apiId, result];
		return [apiId, { ...result, landscapeImageDataUrl: undefined }];
	});
}

function keepCombinedStatus(category: ScanCategory | null): boolean {
	// Safe friends are not shown in the filtered card grid; keeping their full
	// provider payloads in memory (and duplicate maps) is unnecessary.
	return category !== null && category !== 'safe';
}

function deserializeCombined(entries: SerializedCombined): CombinedStatus<UserStatus> {
	return new Map(entries);
}

function buildPersisted(target: ScanSession): PersistedFriendsScan {
	const completed: Array<[string, PersistedFriendResult]> = [];
	for (const friendId of target.completedIds) {
		const bucket = target.buckets.get(friendId);
		if (!bucket) continue;

		const entry: PersistedFriendResult = {
			category: bucket.category,
			fromIntegration: bucket.fromIntegration
		};
		const combined = target.statuses.get(friendId);
		if (bucket.category && bucket.category !== 'safe' && combined) {
			entry.combined = serializeCombined(combined);
		}
		completed.push([friendId, entry]);
	}

	const detail = target.state.detail
		? { total: target.state.detail.total, providers: target.state.detail.providers }
		: null;

	return {
		version: 1,
		userId: target.userId,
		isOwnFriends: target.isOwnFriends,
		listKind: target.listKind,
		phase: target.state.phase,
		percent: target.state.percent,
		detail,
		counts: [...target.state.counts.entries()],
		friendIds: [...target.friendIds],
		completed,
		writerId: target.writerId,
		updatedAt: Date.now()
	};
}

async function readPersisted(
	userId: string,
	listKind: FriendScanListKind
): Promise<PersistedFriendsScan | null> {
	const value = await getStorage<PersistedFriendsScan | null>(
		'local',
		stateKey(userId, listKind),
		null
	);
	if (value?.userId !== userId || value.listKind !== listKind) return null;

	if (Date.now() - value.updatedAt > RESUME_TTL_MS) {
		void removeStorage('local', [stateKey(userId, listKind), heartbeatKey(userId, listKind)]);
		return null;
	}

	return value;
}

// Applies a persisted record to a session. `initial` performs the one-time
// store reset; later calls only merge friends the follower has not seen yet.
function applyPersisted(
	target: ScanSession,
	persisted: PersistedFriendsScan,
	initial: boolean
): void {
	if (initial) {
		target.friendIds = [...persisted.friendIds];
		target.statuses.clear();
		target.buckets.clear();
		target.completedIds.clear();
		target.hydratedIds.clear();
		beginFriendsScan(target.userId);
		setFriendsScanFriendIds(target.userId, target.friendIds);
	} else if (persisted.friendIds.length !== target.friendIds.length) {
		target.friendIds = [...persisted.friendIds];
		setFriendsScanFriendIds(target.userId, target.friendIds);
	}

	for (const [friendId, entry] of persisted.completed) {
		if (target.hydratedIds.has(friendId)) continue;

		const combined: CombinedStatus<UserStatus> = entry.combined
			? deserializeCombined(entry.combined)
			: new Map<string, CustomApiResult<UserStatus>>();
		if (keepCombinedStatus(entry.category)) {
			target.statuses.set(friendId, combined);
		}
		target.buckets.set(friendId, {
			category: entry.category,
			fromIntegration: entry.fromIntegration
		});
		target.completedIds.add(friendId);
		target.hydratedIds.add(friendId);
		recordFriendScanResult(target.userId, friendId, entry.category, combined);
	}

	target.state = {
		userId: target.userId,
		isOwnFriends: persisted.isOwnFriends,
		listKind: target.listKind,
		phase: persisted.phase,
		percent: Math.max(target.state.percent, persisted.percent),
		detail: persisted.detail ? { ...persisted.detail } : null,
		counts: new Map(persisted.counts)
	};
	publish(target);

	if (persisted.phase === 'complete') {
		finishFriendsScan(target.userId);
	} else if (persisted.phase === 'error') {
		failFriendsScan(target.userId);
	}
}

const EMPTY_COMBINED: CombinedStatus<UserStatus> = new Map();

function buildResume(target: ScanSession): FriendScanResume | null {
	if (target.friendIds.length === 0) return null;

	const results = new Map<
		string,
		{
			category: ScanCategory | null;
			fromIntegration: boolean;
			combined: CombinedStatus<UserStatus>;
		}
	>();

	for (const friendId of target.completedIds) {
		const bucket = target.buckets.get(friendId);
		if (!bucket) continue;
		results.set(friendId, {
			category: bucket.category,
			fromIntegration: bucket.fromIntegration,
			combined: target.statuses.get(friendId) ?? EMPTY_COMBINED
		});
	}

	return { friendIds: [...target.friendIds], results };
}

function persistNow(target: ScanSession): void {
	if (session !== target || !isWriter(target)) return;
	if (target.persistInFlight) {
		target.persistPending = true;
		return;
	}
	target.persistInFlight = true;
	target.persistPending = false;
	const record = buildPersisted(target);
	const heartbeat = {
		writerId: target.writerId,
		updatedAt: Date.now()
	} satisfies PersistedHeartbeat;
	void setStorageMulti('local', {
		[stateKey(target.userId, target.listKind)]: record,
		[heartbeatKey(target.userId, target.listKind)]: heartbeat
	})
		.catch(() => {})
		.finally(() => {
			target.persistInFlight = false;
			if (
				target.persistPending &&
				session === target &&
				!target.following &&
				target.writerId === WRITER_ID
			) {
				target.persistPending = false;
				persistNow(target);
			}
		});
}

function schedulePersist(target: ScanSession): void {
	if (!isWriter(target) || target.persistTimer !== null) return;
	target.persistTimer = setTimeout(() => {
		target.persistTimer = null;
		persistNow(target);
	}, PERSIST_INTERVAL_MS);
}

function writeHeartbeat(target: ScanSession): void {
	if (session !== target || !isWriter(target)) return;
	void setStorage('local', heartbeatKey(target.userId, target.listKind), {
		writerId: target.writerId,
		updatedAt: Date.now()
	} satisfies PersistedHeartbeat);
}

function startHeartbeat(target: ScanSession): void {
	if (target.heartbeatTimer !== null) return;
	// Claim liveness immediately so a tab opening right after this one sees an
	// active writer instead of starting a duplicate scan.
	writeHeartbeat(target);
	target.heartbeatTimer = setInterval(() => writeHeartbeat(target), HEARTBEAT_MS);
}

function stopHeartbeat(target: ScanSession): void {
	if (target.heartbeatTimer === null) return;
	clearInterval(target.heartbeatTimer);
	target.heartbeatTimer = null;
}

function clearFollowTimer(target: ScanSession): void {
	if (target.followTimer === null) return;
	clearTimeout(target.followTimer);
	target.followTimer = null;
}

function scheduleFollowCheck(target: ScanSession): void {
	if (!target.following) return;
	clearFollowTimer(target);
	target.followTimer = setTimeout(() => {
		target.followTimer = null;
		if (session !== target || !target.following) return;
		void takeOver(target);
	}, FOLLOW_STALE_MS);
}

async function takeOver(target: ScanSession): Promise<void> {
	if (session !== target || !target.following) return;

	// Claim the record first so two followers that notice the same stale writer
	// do not both resume the remaining friends.
	const claim = buildPersisted(target);
	claim.writerId = WRITER_ID;
	claim.updatedAt = Date.now();
	await setStorage('local', stateKey(target.userId, target.listKind), claim);
	await setStorage('local', heartbeatKey(target.userId, target.listKind), {
		writerId: WRITER_ID,
		updatedAt: Date.now()
	} satisfies PersistedHeartbeat);

	await new Promise((resolve) => setTimeout(resolve, TAKEOVER_JITTER_MS));
	if (session !== target) return;

	const latest = await readPersisted(target.userId, target.listKind);
	if (latest && latest.writerId !== WRITER_ID) {
		target.lastSeenAt = latest.updatedAt;
		applyPersisted(target, latest, false);
		if (latest.phase === 'scanning') scheduleFollowCheck(target);
		return;
	}

	target.following = false;
	target.writerId = WRITER_ID;
	target.unsubscribeStorage?.();
	target.unsubscribeStorage = null;
	startHeartbeat(target);
	persistNow(target);
	void runScan(target, buildResume(target));
}

function subscribeToPersisted(target: ScanSession): void {
	const unsubscribeState = subscribeStorageKey<PersistedFriendsScan | undefined>(
		'local',
		stateKey(target.userId, target.listKind),
		(value) => {
			if (
				session !== target ||
				value?.userId !== target.userId ||
				value.listKind !== target.listKind
			)
				return;
			if (value.writerId === WRITER_ID) return;
			if (value.updatedAt < target.lastSeenAt) return;

			target.lastSeenAt = value.updatedAt;
			applyPersisted(target, value, false);

			if (value.phase === 'scanning') {
				scheduleFollowCheck(target);
			} else {
				clearFollowTimer(target);
			}
		}
	);

	const unsubscribeHeartbeat = subscribeStorageKey<PersistedHeartbeat | undefined>(
		'local',
		heartbeatKey(target.userId, target.listKind),
		(value) => {
			if (session !== target || !value || value.writerId === WRITER_ID) return;
			target.lastSeenAt = Math.max(target.lastSeenAt, value.updatedAt);
			scheduleFollowCheck(target);
		}
	);

	target.unsubscribeStorage = () => {
		unsubscribeState();
		unsubscribeHeartbeat();
	};
}

function cancelRelease(target: ScanSession): void {
	if (target.releaseTimer === null) return;
	clearTimeout(target.releaseTimer);
	target.releaseTimer = null;
}

function scheduleRelease(target: ScanSession): void {
	if (target.releaseTimer !== null) return;
	// Release the in-memory session shortly after the last subscriber leaves even
	// when the scan is complete. The persisted record stays for resume via
	// RESUME_TTL_MS, so keeping every friend's status maps in memory for minutes
	// after leaving the page is unnecessary.
	target.releaseTimer = setTimeout(() => {
		target.releaseTimer = null;
		if (session !== target || target.subscribers > 0) return;
		stopSession(target, false);
	}, RELEASE_GRACE_MS);
}

function stopSession(target: ScanSession, clearPersisted: boolean): void {
	target.controller?.abort();
	target.controller = null;
	cancelRelease(target);
	clearFollowTimer(target);
	stopHeartbeat(target);
	target.unsubscribeStorage?.();
	target.unsubscribeStorage = null;

	if (target.persistTimer !== null) {
		clearTimeout(target.persistTimer);
		target.persistTimer = null;
	}
	target.persistPending = false;

	if (clearPersisted) {
		void removeStorage('local', [
			stateKey(target.userId, target.listKind),
			heartbeatKey(target.userId, target.listKind)
		]);
	}

	if (session !== target) return;
	session = null;
	friendsScanState.set(emptyState(null));
	resetFriendsScan();
}

async function runScan(target: ScanSession, resume: FriendScanResume | null): Promise<void> {
	const { userId, isOwnFriends } = target;
	const controller = new AbortController();
	target.controller = controller;

	try {
		const result = await scanFriendsForUser(
			userId,
			isOwnFriends,
			(percent, detail) => {
				if (session !== target || controller.signal.aborted) return;
				target.state = {
					...target.state,
					// A resumed run starts its percentage from the restored friend
					// count, which can be below the last reported provider progress.
					percent: Math.max(target.state.percent, percent),
					...(detail ? { detail, counts: detail.counts ?? target.state.counts } : {})
				};
				schedulePublish(target);
				schedulePersist(target);
			},
			controller.signal,
			{
				onFriendIds: (ids) => {
					if (session !== target || controller.signal.aborted) return;
					target.friendIds = [...ids];
					setFriendsScanFriendIds(userId, ids);
					schedulePersist(target);
				},
				onFriendResult: (friendId, category, fromIntegration, combined) => {
					if (session !== target || controller.signal.aborted) return;
					if (keepCombinedStatus(category)) {
						target.statuses.set(friendId, combined);
					} else {
						target.statuses.delete(friendId);
					}
					target.buckets.set(friendId, { category, fromIntegration });
					recordFriendScanResult(userId, friendId, category, combined);
					schedulePersist(target);
				},
				onFriendComplete: (friendId, combined) => {
					if (session !== target || controller.signal.aborted) return;
					target.completedIds.add(friendId);
					const category = target.buckets.get(friendId)?.category ?? null;
					if (keepCombinedStatus(category)) {
						target.statuses.set(friendId, combined);
					} else {
						target.statuses.delete(friendId);
					}
					schedulePersist(target);
				}
			},
			resume ?? undefined,
			target.listKind
		);

		if (session !== target || controller.signal.aborted) return;

		target.controller = null;
		target.state = {
			...target.state,
			phase: 'complete',
			percent: 100,
			counts: result
		};
		publish(target);
		finishFriendsScan(userId);
		stopHeartbeat(target);
		persistNow(target);

		if (target.subscribers === 0) scheduleRelease(target);
	} catch (error) {
		if (session !== target || controller.signal.aborted || isAbortError(error)) return;

		target.controller = null;
		target.state = { ...target.state, phase: 'error' };
		publish(target);
		failFriendsScan(userId);
		stopHeartbeat(target);
		persistNow(target);
		logger.error('Friends scan failed', error);

		if (target.subscribers === 0) scheduleRelease(target);
	}
}

function createSession(
	userId: string,
	isOwnFriends: boolean,
	listKind: FriendScanListKind
): ScanSession {
	const target: ScanSession = {
		userId,
		isOwnFriends,
		listKind,
		subscribers: 0,
		controller: null,
		releaseTimer: null,
		persistTimer: null,
		persistInFlight: false,
		persistPending: false,
		publishScheduled: false,
		followTimer: null,
		heartbeatTimer: null,
		unsubscribeStorage: null,
		following: false,
		writerId: WRITER_ID,
		lastSeenAt: 0,
		state: emptyState(userId, isOwnFriends, listKind),
		friendIds: [],
		statuses: new Map(),
		buckets: new Map(),
		completedIds: new Set(),
		hydratedIds: new Set()
	};

	beginFriendsScan(userId);
	return target;
}

async function initializeSession(target: ScanSession): Promise<void> {
	try {
		const persisted = await readPersisted(target.userId, target.listKind);
		if (session !== target) return;

		if (persisted) {
			applyPersisted(target, persisted, true);
			target.lastSeenAt = persisted.updatedAt;

			if (persisted.phase !== 'scanning') return;

			const heartbeat = await getStorage<PersistedHeartbeat | null>(
				'local',
				heartbeatKey(target.userId, target.listKind),
				null
			);
			if (session !== target) return;

			const writerAlive =
				heartbeat !== null &&
				heartbeat.writerId === persisted.writerId &&
				Date.now() - heartbeat.updatedAt < FOLLOW_STALE_MS;

			if (writerAlive) {
				logger.debug('Friends scan: following live writer', {
					userId: target.userId,
					completed: target.completedIds.size
				});
				target.following = true;
				target.writerId = '';
				subscribeToPersisted(target);
				scheduleFollowCheck(target);
				return;
			}

			// The writer stopped before finishing (page reload/close). Continue its
			// work from the friends it had already resolved.
			logger.debug('Friends scan: resuming persisted scan', {
				userId: target.userId,
				completed: target.completedIds.size,
				total: target.friendIds.length
			});
			target.following = false;
			target.writerId = WRITER_ID;
			startHeartbeat(target);
			persistNow(target);
			void runScan(target, buildResume(target));
			return;
		}

		target.following = false;
		target.writerId = WRITER_ID;
		startHeartbeat(target);
		persistNow(target);
		void runScan(target, null);
	} catch (error) {
		logger.error('Failed to restore friends scan state', error);
		if (session !== target) return;
		target.following = false;
		target.writerId = WRITER_ID;
		startHeartbeat(target);
		persistNow(target);
		void runScan(target, null);
	}
}

/**
 * Join the scan for a user, starting one if it is not already running. Late
 * joiners (a profile followed by its friends page, or the reverse) reuse the
 * in-flight scan and receive its current progress immediately. When the page
 * was torn down, the persisted record is followed or resumed instead.
 *
 * Returns a release function for the component's cleanup.
 */
export function joinFriendsScan(
	userId: string,
	isOwnFriends: boolean,
	listKind: FriendScanListKind = 'friends'
): () => void {
	if (session !== null && (session.userId !== userId || session.listKind !== listKind)) {
		stopSession(session, false);
	}

	if (session === null) {
		session = createSession(userId, isOwnFriends, listKind);
		session.subscribers = 1;
		publish(session);
		void initializeSession(session);
		const joined = session;
		return () => releaseFriendsScan(joined);
	}

	cancelRelease(session);
	session.subscribers += 1;
	logger.debug('Friends scan: reusing in-memory session', {
		userId,
		listKind,
		phase: session.state.phase,
		percent: session.state.percent
	});
	const joined = session;
	return () => releaseFriendsScan(joined);
}

function releaseFriendsScan(target: ScanSession): void {
	if (session !== target) return;
	target.subscribers = Math.max(0, target.subscribers - 1);
	if (target.subscribers === 0) scheduleRelease(target);
}

/**
 * Restart the scan for a user (the retry action). Subscribers are preserved so
 * every mounted panel follows the fresh run.
 */
export function restartFriendsScan(
	userId: string,
	isOwnFriends: boolean,
	listKind: FriendScanListKind = 'friends'
): void {
	if (session !== null && (session.userId !== userId || session.listKind !== listKind)) {
		stopSession(session, false);
	}

	if (session === null) {
		session = createSession(userId, isOwnFriends, listKind);
		publish(session);
	}

	const target = session;
	cancelRelease(target);
	clearFollowTimer(target);
	target.controller?.abort();
	target.controller = null;
	target.unsubscribeStorage?.();
	target.unsubscribeStorage = null;
	target.persistPending = false;
	target.following = false;
	target.writerId = WRITER_ID;
	target.friendIds = [];
	target.statuses.clear();
	target.buckets.clear();
	target.completedIds.clear();
	target.hydratedIds.clear();
	target.state = emptyState(userId, isOwnFriends, target.listKind);
	beginFriendsScan(userId);
	publish(target);
	startHeartbeat(target);
	persistNow(target);
	void runScan(target, null);
}

/**
 * Abandon the active scan entirely and forget its persisted progress. Used when
 * viewer-scoped caches are cleared (API key change), where replaying the
 * previous viewer's scan would be wrong.
 */
export function stopFriendsScan(): void {
	if (session === null) return;
	stopSession(session, true);
}
