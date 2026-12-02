import type {
  Room,
  User,
  Song,
  QueueItem,
  CreateRoomRequest,
  JoinRoomRequest,
  AddToQueueRequest,
  SongGroupResult,
  GroupVersionsResponse,
  RoomState,
} from '../shared/types';

const API_BASE = '/api';

export const api = {
  // Rooms
  async createRoom(data: CreateRoomRequest): Promise<{ room: Room; user: User }> {
    const res = await fetch(`${API_BASE}/rooms/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    
    // Check if response is actually JSON
    const contentType = res.headers.get('content-type');
    if (!contentType || !contentType.includes('application/json')) {
      const text = await res.text();
      console.error('Non-JSON response:', text.substring(0, 200));
      throw new Error(`Server returned ${res.status}: ${text.substring(0, 100)}`);
    }
    
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || `Failed to create room: ${res.status}`);
    }
    
    return res.json();
  },

  async getRoomByCode(code: string): Promise<{ room: Room }> {
    const res = await fetch(
      `${API_BASE}/rooms/code/${encodeURIComponent(code)}?t=${Date.now()}`,
      {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Pragma: 'no-cache',
        },
      }
    );
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({ error: 'Room not found' }));
      const error = new Error(errorData.error || 'Room not found');
      (error as any).status = res.status; // Attach status for differentiation
      throw error;
    }
    return res.json();
  },

  async getRoom(roomId: string): Promise<{ room: Room }> {
    const res = await fetch(`${API_BASE}/rooms/${roomId}`);
    if (!res.ok) throw new Error('Room not found');
    return res.json();
  },

  async getRoomState(roomId: string, userId?: string): Promise<RoomState> {
    // ENFORCE: No caching - fresh data every poll
    // Phase 2.1: Pass userId for activity tracking
    const url = new URL(`${API_BASE}/rooms/${roomId}/state`, window.location.origin);
    url.searchParams.set('t', Date.now().toString());
    if (userId) {
      url.searchParams.set('userId', userId);
    }
    
    const res = await fetch(url.toString(), {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache'
      }
    });
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({ error: 'Failed to get room state' }));
      const error = new Error(errorData.error || 'Failed to get room state');
      (error as any).status = res.status; // Attach status for differentiation
      throw error;
    }
    return res.json();
  },

  async joinRoom(data: JoinRoomRequest): Promise<{ room: Room; user: User }> {
    const res = await fetch(`${API_BASE}/rooms/join`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({ error: 'Failed to join room' }));
      const error = new Error(errorData.error || 'Failed to join room');
      (error as any).status = res.status; // Attach status for differentiation
      throw error;
    }
    return res.json();
  },

  // Phase 2: Leave room functionality
  async leaveRoom(roomId: string, userId: string): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${API_BASE}/rooms/${roomId}/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || 'Failed to leave room');
    }
    return res.json();
  },

  // Songs - Group-aware search (per Songs_API_Contract.md)
  async searchSongs(params: {
    q?: string;
    limit?: number;
  }): Promise<{ query: string; results: SongGroupResult[] }> {
    const query = new URLSearchParams();
    if (params.q) query.set('q', params.q);
    if (params.limit) query.set('limit', params.limit.toString());

    const url = `${API_BASE}/songs/search?${query}`;
    console.log('Group-aware search URL:', url);
    const res = await fetch(url);
    
    if (!res.ok) {
      const errorText = await res.text();
      console.error('Search failed:', res.status, errorText);
      throw new Error(`Search failed: ${res.status} ${errorText}`);
    }
    
    const data = await res.json();
    console.log('Search response:', data);
    return data;
  },

  // Get versions for a song group
  async getGroupVersions(groupId: string): Promise<GroupVersionsResponse> {
    const url = `${API_BASE}/songs/group/${groupId}/versions`;
    const res = await fetch(url);
    
    if (!res.ok) {
      const errorText = await res.text();
      console.error('Get versions failed:', res.status, errorText);
      throw new Error(`Failed to get versions: ${res.status} ${errorText}`);
    }
    
    return res.json();
  },

  async getSong(songId: string): Promise<{ song: Song }> {
    const res = await fetch(`${API_BASE}/songs/${songId}`);
    if (!res.ok) throw new Error('Song not found');
    return res.json();
  },

  async getSongGroup(songId: string): Promise<{ group: SongGroupResult }> {
    const res = await fetch(`${API_BASE}/songs/${songId}/group`);
    if (!res.ok) throw new Error('Song group not found');
    return res.json();
  },

  async getHistory(roomId: string, userId: string): Promise<{ history: any[] }> {
    const res = await fetch(`${API_BASE}/songs/history/${roomId}/${userId}`);
    if (!res.ok) throw new Error('Failed to fetch history');
    return res.json();
  },

  // Queue
  async getQueue(roomId: string): Promise<{ queue: QueueItem[] }> {
    const res = await fetch(`${API_BASE}/queue/${roomId}`);
    if (!res.ok) throw new Error('Failed to fetch queue');
    return res.json();
  },

  async addToQueue(data: AddToQueueRequest): Promise<{ queueItem: QueueItem }> {
    console.log('[api] addToQueue request:', data);
    const res = await fetch(`${API_BASE}/queue/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    console.log('[api] addToQueue response status:', res.status);
    if (!res.ok) {
      const errorData = await res.json().catch(() => null);
      const msg = errorData?.error || 'Failed to add to queue';
      console.error('[api] addToQueue error:', errorData || msg);
      throw new Error(typeof msg === 'string' ? msg : 'Failed to add to queue');
    }
    const result = await res.json();
    console.log('[api] addToQueue success:', result);
    return result;
  },

  async addYouTubeToQueue(data: {
    room_id: string;
    user_id: string;
    youtube_url: string;
    title?: string;
  }): Promise<{ queueItem: QueueItem }> {
    console.log('[api] addYouTubeToQueue request:', data);
    const res = await fetch(`${API_BASE}/queue/add-youtube`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    console.log('[api] addYouTubeToQueue response status:', res.status);
    if (!res.ok) {
      const errorData = await res.json().catch(() => null);
      const msg = errorData?.error || 'Failed to add YouTube video';
      console.error('[api] addYouTubeToQueue error:', errorData || msg);
      throw new Error(typeof msg === 'string' ? msg : 'Failed to add YouTube video');
    }
    const result = await res.json();
    console.log('[api] addYouTubeToQueue success:', result);
    return result;
  },

  async removeQueueItem(
    queueItemId: string,
    userId: string,
    roomId?: string
  ): Promise<{ success: boolean; message: string }> {
    console.log('[api] removeQueueItem request:', { queueItemId, userId, roomId });
    const qs = new URLSearchParams({ user_id: userId });
    if (roomId) qs.set('room_id', roomId);
    const res = await fetch(`${API_BASE}/queue/item/${queueItemId}?${qs.toString()}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, room_id: roomId }),
    });
    console.log('[api] removeQueueItem response status:', res.status);
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({ error: 'Unknown error' }));
      console.error('[api] removeQueueItem error:', errorData);
      throw new Error(errorData.error || `Failed to remove from queue: ${res.status}`);
    }
    const result = await res.json();
    console.log('[api] removeQueueItem success:', result);
    return result;
  },

  // Backend-controlled playback (TV mode)
  async getCurrentSong(roomId: string): Promise<{ queueItem: QueueItem | null }> {
    const res = await fetch(`${API_BASE}/queue/${roomId}/current`);
    if (!res.ok) throw new Error('Failed to get current song');
    return res.json();
  },

  /**
   * Advance playback to next song (TV-only)
   * Called when video ends or "Play Next" clicked
   * Atomic state transition: current→completed, next→playing
   */
  async advancePlayback(
    roomId: string,
    opts?: { tvId?: string; userId?: string }
  ): Promise<{ success: boolean; advanced: boolean }> {
    const res = await fetch(`${API_BASE}/rooms/${roomId}/advance`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache'
      },
      cache: 'no-store',
      body: JSON.stringify({
        tv_id: opts?.tvId || undefined,
        user_id: opts?.userId || undefined,
      }),
    });
    
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || 'Failed to advance playback');
    }
    
    return res.json();
  },

  /** Host-only remote pause/resume for TVs (Model 2 hostControl anchor). */
  async setPlayback(
    roomId: string,
    userId: string,
    action: 'pause' | 'resume'
  ): Promise<{ success: boolean; action: string }> {
    const res = await fetch(`${API_BASE}/rooms/${roomId}/playback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ user_id: userId, action }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || `Failed to ${action} playback`);
    }
    return res.json();
  },

  async markAsCompleted(
    queueItemId: string,
    roomId: string,
    userId: string,
    songId: string
  ): Promise<void> {
    const res = await fetch(`${API_BASE}/queue/item/${queueItemId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room_id: roomId, user_id: userId, song_id: songId }),
    });
    if (!res.ok) throw new Error('Failed to mark as completed');
  },

  async skipSong(queueItemId: string, roomId: string): Promise<void> {
    const res = await fetch(`${API_BASE}/queue/item/${queueItemId}/skip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room_id: roomId }),
    });
    if (!res.ok) throw new Error('Failed to skip song');
  },

  async removeFromQueue(queueItemId: string, roomId: string, userId: string): Promise<void> {
    const res = await fetch(`${API_BASE}/queue/item/${queueItemId}?room_id=${roomId}&user_id=${userId}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error('Failed to remove from queue');
  },

  async reorderQueueItem(
    queueItemId: string,
    direction: 'up' | 'down' | 'top',
    userId: string,
    roomId?: string
  ): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${API_BASE}/queue/item/${queueItemId}/reorder`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction, user_id: userId, room_id: roomId }),
    });
    
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || `Failed to reorder: ${res.status}`);
    }
    
    return res.json();
  },

  async reorderQueue(
    queueItemId: string,
    newPosition: number,
    roomId: string
  ): Promise<void> {
    const res = await fetch(`${API_BASE}/queue/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        queue_item_id: queueItemId,
        new_position: newPosition,
        room_id: roomId,
      }),
    });
    if (!res.ok) throw new Error('Failed to reorder queue');
  },

  // User preferences
  async getUserPreferences(userId: string): Promise<{ preferences: any }> {
    const res = await fetch(`${API_BASE}/users/${userId}/preferences`);
    if (!res.ok) throw new Error('Failed to fetch preferences');
    return res.json();
  },

  async updateUserPreferences(
    userId: string,
    preferences: { preferred_language?: string; preferred_version_type?: string | null; auto_add_favorite?: boolean }
  ): Promise<{ preferences: any }> {
    const res = await fetch(`${API_BASE}/users/${userId}/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(preferences),
    });
    if (!res.ok) throw new Error('Failed to update preferences');
    return res.json();
  },

  // User history
  async getUserRecentSongs(userId: string, limit: number = 20): Promise<{ history: any[] }> {
    const res = await fetch(`${API_BASE}/users/${userId}/history/recent?limit=${limit}`);
    if (!res.ok) throw new Error('Failed to fetch recent songs');
    return res.json();
  },

  async getUserStatus(roomId: string, userId: string): Promise<{ status: string; participant: any }> {
    const res = await fetch(`${API_BASE}/rooms/${roomId}/user-status?userId=${userId}`);
    if (!res.ok) {
      throw new Error('Failed to get user status');
    }
    return res.json();
  },

  // v4.5.2: History is now user-global (not room-specific)
  async getUserHistory(userId: string): Promise<{ history: any[] }> {
    const url = `${API_BASE}/users/${userId}/history`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Failed to fetch history');
    return res.json();
  },

  // Favorites
  async getUserFavorites(userId: string): Promise<{ favorites: Song[] }> {
    const res = await fetch(`${API_BASE}/users/${userId}/favorites`);
    if (!res.ok) throw new Error('Failed to fetch favorites');
    return res.json();
  },

  async addFavorite(
    userId: string,
    songId: string,
    opts?: { youtube_url?: string; title?: string }
  ): Promise<{ success: boolean; message: string; favorite_id?: string }> {
    const res = await fetch(`${API_BASE}/users/${userId}/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        song_id: songId,
        youtube_url: opts?.youtube_url,
        title: opts?.title,
      }),
    });
    if (!res.ok) throw new Error('Failed to add favorite');
    return res.json();
  },

  async removeFavorite(userId: string, songId: string): Promise<{ success: boolean; message: string }> {
    const res = await fetch(
      `${API_BASE}/users/${userId}/favorites?songId=${encodeURIComponent(songId)}`,
      { method: 'DELETE' }
    );
    if (!res.ok) throw new Error('Failed to remove favorite');
    return res.json();
  },
};

