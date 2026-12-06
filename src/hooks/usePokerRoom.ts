import { useState, useEffect, useCallback, useRef } from "react";
import { supabase } from "@/integrations/supabase/client";
import { getBrowserId } from "@/lib/poker/browserId";
import type { PokerLedgerSession } from "@/lib/poker/pokerLedger";
import type { RealtimeChannel } from "@supabase/supabase-js";

// Generates a clean 6-character uppercase room code like "PK8F2M"
const generateRoomCode = (): string => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // unambiguous characters
  let code = "PK";
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
};

// Generates an unambiguous secret token for write-access share links
const generateWriteKey = (): string => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  let key = "";
  for (let i = 0; i < 12; i++) {
    key += chars[Math.floor(Math.random() * chars.length)];
  }
  return key;
};

export interface PokerRoom {
  id: string;
  room_code: string;
  room_name: string;
  creator_id: string;
  write_key?: string;
  session_data: PokerLedgerSession;
  status: "active" | "ended";
  created_at: string;
  updated_at: string;
}

interface UsePokerRoomReturn {
  room: PokerRoom | null;
  isCreator: boolean;
  isLoading: boolean;
  error: string | null;
  isConnected: boolean;

  createRoom: (roomName: string, initialSession: PokerLedgerSession) => Promise<string | null>;
  joinRoom: (roomCode: string) => Promise<boolean>;
  updateRoomSession: (session: PokerLedgerSession) => Promise<void>;
  ensureWriteKey: () => Promise<string | null>;
  endRoom: () => Promise<void>;
  leaveRoom: () => void;
}

// Helper to ensure a valid auth id (anonymous or existing session)
const getOrCreateUserId = async (): Promise<string> => {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.user?.id) return session.user.id;

    const { data, error } = await supabase.auth.signInAnonymously();
    if (!error && data?.user?.id) return data.user.id;
  } catch (err) {
    console.warn("Anonymous auth failed, falling back to browserId:", err);
  }
  return getBrowserId();
};

// Ensure player is registered in room_players so RLS allows updates to game_rooms
const ensureRoomPlayer = async (roomId: string, playerId: string, playerName: string, isHost: boolean) => {
  try {
    const { data: existing } = await supabase
      .from("room_players")
      .select("id")
      .eq("room_id", roomId)
      .eq("player_id", playerId)
      .maybeSingle();

    if (!existing) {
      await supabase.from("room_players").insert({
        room_id: roomId,
        player_id: playerId,
        player_name: playerName,
        is_host: isHost,
        is_ready: true,
      });
    }
  } catch (err) {
    console.warn("Failed to ensure room_players entry:", err);
  }
};

const parseRoomFromRow = (row: any): PokerRoom => {
  const gameState = (row.game_state || {}) as any;
  const sessionData = (gameState.session_data || {}) as PokerLedgerSession;
  return {
    id: row.id,
    room_code: row.room_code,
    room_name: gameState.room_name || row.host_name || "Poker Room",
    creator_id: row.host_id,
    write_key: typeof gameState.write_key === "string" ? gameState.write_key : undefined,
    session_data: sessionData,
    status: row.status === "finished" || row.status === "ended" ? "ended" : "active",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
};

export const usePokerRoom = (): UsePokerRoomReturn => {
  const [room, setRoom] = useState<PokerRoom | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string>(getBrowserId());
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const tabClientIdRef = useRef<string>(
    `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  );
  const lastLocalPushTimeRef = useRef<number>(0);

  // Initialize user id
  useEffect(() => {
    getOrCreateUserId().then((uid) => {
      if (uid) setCurrentUserId(uid);
    });
  }, []);

  // Determine if current user is the host
  const isCreator = Boolean(
    room &&
      (room.creator_id === currentUserId ||
        localStorage.getItem(`poker_room_host_${room.room_code}`) === "true")
  );

  // Subscribe to realtime updates for a room (both broadcast & postgres_changes)
  const subscribeToRoom = useCallback((roomCode: string) => {
    if (channelRef.current) {
      supabase.removeChannel(channelRef.current);
      channelRef.current = null;
    }

    const channelName = `poker_ledger_room_${roomCode}`;
    const channel = supabase.channel(channelName, {
      config: { broadcast: { self: false } },
    });

    channel
      // 1. Instant sub-millisecond broadcast mirror from host or write-access editor
      .on(
        "broadcast",
        { event: "session_sync" },
        ({ payload }: { payload: any }) => {
          if (!payload) return;
          // Ignore self-broadcasts if echoed
          if (payload.senderId && payload.senderId === tabClientIdRef.current) return;

          const incomingSession: PokerLedgerSession | null = payload.session?.players
            ? payload.session
            : payload.players
            ? payload
            : null;

          if (incomingSession) {
            setRoom((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                session_data: incomingSession,
                updated_at: new Date().toISOString(),
              };
            });
          }
        }
      )
      // 2. Postgres database row changes
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "game_rooms",
          filter: `room_code=eq.${roomCode}`,
        },
        (payload: any) => {
          if (payload.eventType === "DELETE") {
            setRoom(null);
            setError("Room has been deleted.");
            setIsConnected(false);
          } else if (payload.new) {
            const gameState = (payload.new.game_state || {}) as any;
            // Skip own recent echo so active local typing isn't clobbered by in-flight DB roundtrip
            if (
              gameState.last_editor_id === tabClientIdRef.current &&
              Date.now() - lastLocalPushTimeRef.current < 3000
            ) {
              return;
            }
            setRoom(parseRoomFromRow(payload.new));
          }
        }
      )
      .subscribe((status: string) => {
        setIsConnected(status === "SUBSCRIBED");
      });

    channelRef.current = channel;
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
    };
  }, []);

  // Periodic polling fallback for all participants (every 3 seconds) so two-way edits always stay in sync
  useEffect(() => {
    if (!room) return;

    const interval = setInterval(async () => {
      // Avoid overwriting very recent local edits while debounce/DB save is in flight
      if (Date.now() - lastLocalPushTimeRef.current < 2500) return;

      try {
        const { data, error: fetchErr } = await supabase
          .from("game_rooms")
          .select("*")
          .eq("room_code", room.room_code)
          .single();

        if (data && !fetchErr) {
          const fresh = parseRoomFromRow(data);
          // Only update state if session data or write_key actually differs
          const freshStr = JSON.stringify(fresh.session_data);
          const currentStr = JSON.stringify(room.session_data);
          if (freshStr !== currentStr || fresh.write_key !== room.write_key) {
            setRoom(fresh);
          }
        }
      } catch {
        // Ignore polling errors
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [room?.room_code, room?.session_data, room?.write_key]);

  // Create a new room
  const createRoom = useCallback(
    async (roomName: string, initialSession: PokerLedgerSession): Promise<string | null> => {
      setIsLoading(true);
      setError(null);

      try {
        const uid = await getOrCreateUserId();
        setCurrentUserId(uid);

        // Try creating with a new room code (retry up to 3 times on duplicate)
        let roomCode = generateRoomCode();
        const writeKey = generateWriteKey();
        let insertedData: any = null;

        for (let attempt = 0; attempt < 3; attempt++) {
          const { data, error: insertError } = await supabase
            .from("game_rooms")
            .insert({
              room_code: roomCode,
              host_id: uid,
              host_name: roomName.trim(),
              status: "waiting",
              max_players: 20,
              game_state: {
                type: "poker_ledger",
                room_name: roomName.trim(),
                session_data: initialSession,
                write_key: writeKey,
              } as any,
            })
            .select()
            .single();

          if (!insertError && data) {
            insertedData = data;
            break;
          }

          if (insertError?.code === "23505") {
            roomCode = generateRoomCode();
            continue;
          }

          throw insertError;
        }

        if (!insertedData) {
          throw new Error("Could not create room code. Please try again.");
        }

        // CRITICAL: Insert host into room_players so RLS allows updates to game_rooms!
        await ensureRoomPlayer(insertedData.id, uid, roomName.trim(), true);

        // Mark this browser as the host for this room
        try {
          localStorage.setItem(`poker_room_host_${roomCode}`, "true");
        } catch (e) {
          console.warn("Failed to set localStorage host flag", e);
        }

        const newRoom = parseRoomFromRow(insertedData);
        setRoom(newRoom);
        subscribeToRoom(roomCode);
        return roomCode;
      } catch (err: any) {
        console.error("Failed to create room:", err);
        const msg = err?.message || "Failed to create room";
        setError(msg);
        return null;
      } finally {
        setIsLoading(false);
      }
    },
    [subscribeToRoom]
  );

  // Join an existing room by code
  const joinRoom = useCallback(
    async (roomCode: string): Promise<boolean> => {
      setIsLoading(true);
      setError(null);

      try {
        const normalizedCode = roomCode.trim().toUpperCase();

        const { data, error: fetchError } = await supabase
          .from("game_rooms")
          .select("*")
          .eq("room_code", normalizedCode)
          .single();

        if (fetchError || !data) {
          setError("Room not found. Please check the code and try again.");
          return false;
        }

        const foundRoom = parseRoomFromRow(data);
        setRoom(foundRoom);
        subscribeToRoom(normalizedCode);

        // Register participant in room_players so RLS permits updates if they have write access
        const uid = await getOrCreateUserId();
        await ensureRoomPlayer(foundRoom.id, uid, "Viewer", false);

        return true;
      } catch (err: any) {
        console.error("Failed to join room:", err);
        setError(err?.message || "Failed to join room");
        return false;
      } finally {
        setIsLoading(false);
      }
    },
    [subscribeToRoom]
  );

  // Ensure a room has a write_key (lazily creates one for legacy rooms created before write-access links)
  const ensureWriteKey = useCallback(async (): Promise<string | null> => {
    if (!room) return null;
    if (room.write_key) return room.write_key;

    const newKey = generateWriteKey();
    try {
      const uid = await getOrCreateUserId();
      await ensureRoomPlayer(room.id, uid, room.room_name, isCreator);

      const { data: latestRow } = await supabase
        .from("game_rooms")
        .select("game_state")
        .eq("id", room.id)
        .maybeSingle();

      const existingState = ((latestRow?.game_state || {}) as Record<string, any>);
      const existingKey = typeof existingState.write_key === "string" ? existingState.write_key : null;
      if (existingKey) {
        setRoom((prev) => (prev ? { ...prev, write_key: existingKey } : prev));
        return existingKey;
      }

      const { error: updateError } = await supabase
        .from("game_rooms")
        .update({
          game_state: {
            ...existingState,
            type: "poker_ledger",
            room_name: room.room_name,
            session_data: existingState.session_data || room.session_data,
            write_key: newKey,
          } as any,
          updated_at: new Date().toISOString(),
        })
        .eq("id", room.id);

      if (!updateError) {
        setRoom((prev) => (prev ? { ...prev, write_key: newKey } : prev));
        return newKey;
      }
    } catch (err) {
      console.error("Failed to ensure write key:", err);
    }
    return null;
  }, [room, isCreator]);

  // Update the session data in the room (host or write-access collaborator)
  const updateRoomSession = useCallback(
    async (session: PokerLedgerSession): Promise<void> => {
      if (!room) return;

      lastLocalPushTimeRef.current = Date.now();

      // 1. Send instant Realtime Broadcast to all viewers/editors on the table
      if (channelRef.current) {
        try {
          channelRef.current.send({
            type: "broadcast",
            event: "session_sync",
            payload: {
              session,
              senderId: tabClientIdRef.current,
            },
          });
        } catch (bErr) {
          console.warn("Broadcast send warning:", bErr);
        }
      }

      // 2. Persist to Supabase game_rooms table
      try {
        const uid = await getOrCreateUserId();
        // Ensure participant entry in room_players so RLS allows UPDATE
        await ensureRoomPlayer(room.id, uid, room.room_name, isCreator);

        const { error: updateError } = await supabase
          .from("game_rooms")
          .update({
            game_state: {
              type: "poker_ledger",
              room_name: room.room_name,
              session_data: session,
              ...(room.write_key ? { write_key: room.write_key } : {}),
              last_editor_id: tabClientIdRef.current,
            } as any,
            updated_at: new Date().toISOString(),
          })
          .eq("id", room.id);

        if (updateError) {
          console.error("Failed to sync room session to Supabase:", updateError);
        } else {
          setRoom((prev) => (prev ? { ...prev, session_data: session } : prev));
        }
      } catch (err) {
        console.error("Error updating room session:", err);
      }
    },
    [room, isCreator]
  );

  // End the room
  const endRoom = useCallback(async (): Promise<void> => {
    if (!room) return;

    try {
      await supabase
        .from("game_rooms")
        .update({ status: "finished", updated_at: new Date().toISOString() })
        .eq("id", room.id);
    } catch (err) {
      console.error("Error ending room:", err);
    }
  }, [room]);

  // Leave / disconnect from room
  const leaveRoom = useCallback(() => {
    if (channelRef.current) {
      supabase.removeChannel(channelRef.current);
      channelRef.current = null;
    }
    setRoom(null);
    setIsConnected(false);
    setError(null);
  }, []);

  return {
    room,
    isCreator,
    isLoading,
    error,
    isConnected,
    createRoom,
    joinRoom,
    updateRoomSession,
    ensureWriteKey,
    endRoom,
    leaveRoom,
  };
};
