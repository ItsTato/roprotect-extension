import { ROBLOX_API } from '../../types/constants';

const FRIENDS_PAGE_LIMIT = 50;
const FRIEND_REQUESTS_PAGE_LIMIT = 100;

// Walks every friends page until the cursor exhausts, throwing AbortError if signal fires mid-iteration
export async function fetchAllFriendIds(
	userId: string,
	onProgress?: (fetched: number) => void,
	signal?: AbortSignal
): Promise<number[]> {
	const allIds: number[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | null = null;

	for (;;) {
		if (signal?.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}

		const params = new URLSearchParams({ limit: String(FRIENDS_PAGE_LIMIT) });
		if (cursor) {
			params.set('cursor', cursor);
		}

		const init: RequestInit = { credentials: 'include' };
		if (signal) {
			init.signal = signal;
		}

		const response = await fetch(
			`${ROBLOX_API.FRIENDS}/v1/users/${userId}/friends/find?${params}`,
			init
		);

		if (!response.ok) {
			throw new Error(`Failed to fetch friends: ${String(response.status)}`);
		}

		const raw = (await response.json()) as Record<string, unknown>;
		const items = (raw['PageItems'] ?? raw['pageItems'] ?? []) as Array<{ id: number }>;
		cursor = (raw['NextCursor'] ?? raw['nextCursor'] ?? null) as string | null;

		for (const friend of items) {
			if (friend.id > 0) {
				allIds.push(friend.id);
			}
		}

		onProgress?.(allIds.length);

		if (!cursor) break;

		// Guard against a backend that echoes the same cursor: without this the loop
		// would append the same page forever.
		if (seenCursors.has(cursor)) break;
		seenCursors.add(cursor);
	}

	return allIds;
}

// Walks every incoming friend request page and collects the requester IDs.
export async function fetchAllFriendRequestIds(
	onProgress?: (fetched: number) => void,
	signal?: AbortSignal
): Promise<number[]> {
	const allIds: number[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | null = null;

	for (;;) {
		if (signal?.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}

		const params = new URLSearchParams({ limit: String(FRIEND_REQUESTS_PAGE_LIMIT) });
		if (cursor) {
			params.set('cursor', cursor);
		}

		const init: RequestInit = { credentials: 'include' };
		if (signal) {
			init.signal = signal;
		}

		const response = await fetch(
			`${ROBLOX_API.FRIENDS}/v1/my/friends/requests?${params.toString()}`,
			init
		);

		if (!response.ok) {
			throw new Error(`Failed to fetch friend requests: ${String(response.status)}`);
		}

		const raw = (await response.json()) as Record<string, unknown>;
		const items = (raw['data'] ?? raw['Data'] ?? []) as Array<{
			id?: number;
			friendRequest?: { senderId?: number };
		}>;
		cursor = (raw['nextPageCursor'] ??
			raw['NextPageCursor'] ??
			raw['nextCursor'] ??
			raw['NextCursor'] ??
			null) as string | null;

		for (const item of items) {
			const id = typeof item.id === 'number' ? item.id : item.friendRequest?.senderId;
			if (typeof id === 'number' && id > 0) {
				allIds.push(id);
			}
		}

		onProgress?.(allIds.length);

		if (!cursor) break;
		if (seenCursors.has(cursor)) break;
		seenCursors.add(cursor);
	}

	return allIds;
}
