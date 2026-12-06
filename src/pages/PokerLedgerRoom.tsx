import { useState, useEffect, useCallback, useRef } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  Copy,
  Share2,
  Eye,
  Shield,
  Loader2,
  AlertTriangle,
  ArrowLeft,
  Pencil,
  Lock,
  Check,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { usePokerRoom } from "@/hooks/usePokerRoom";
import type { PokerLedgerSession } from "@/lib/poker/pokerLedger";
import PokerLedger from "@/pages/PokerLedger";

const PokerLedgerRoom = () => {
  const navigate = useNavigate();
  const { roomCode } = useParams<{ roomCode: string }>();
  const [searchParams] = useSearchParams();
  const {
    room,
    isCreator,
    isLoading,
    isConnected,
    joinRoom,
    updateRoomSession,
    ensureWriteKey,
    leaveRoom,
  } = usePokerRoom();

  const [hasJoined, setHasJoined] = useState(false);
  const [isShareOpen, setIsShareOpen] = useState(false);
  const [shareAccessType, setShareAccessType] = useState<"readonly" | "write">("readonly");
  const [isGeneratingKey, setIsGeneratingKey] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const invalidKeyWarnedRef = useRef(false);
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Determine whether URL provides valid write access
  const accessParam = searchParams.get("access");
  const keyParam = searchParams.get("key");
  const hasWriteAccess = Boolean(
    room &&
      accessParam === "write" &&
      keyParam &&
      room.write_key &&
      keyParam === room.write_key
  );
  const canEdit = isCreator || hasWriteAccess;

  // Warn once if URL claims ?access=write but key is invalid
  useEffect(() => {
    if (
      room &&
      !isCreator &&
      accessParam === "write" &&
      !hasWriteAccess &&
      !invalidKeyWarnedRef.current
    ) {
      invalidKeyWarnedRef.current = true;
      toast({
        title: "Read-Only Access",
        description: "The write-access key in this link is invalid or expired. Opened in view-only mode.",
        variant: "destructive",
      });
    }
  }, [room, isCreator, accessParam, hasWriteAccess]);

  // Auto-join room on mount
  useEffect(() => {
    if (roomCode && !hasJoined && !room) {
      joinRoom(roomCode).then((ok) => {
        setHasJoined(true);
        if (!ok) {
          toast({
            title: "Room not found",
            description: `No room with code "${roomCode}" exists.`,
            variant: "destructive",
          });
        }
      });
    }
  }, [roomCode, hasJoined, room, joinRoom]);

  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const roomRef = useRef(room);
  roomRef.current = room;
  const updateRoomSessionRef = useRef(updateRoomSession);
  updateRoomSessionRef.current = updateRoomSession;

  // Debounced sync: host or write-access user pushes session changes to Supabase
  const handleSessionChange = useCallback(
    (session: PokerLedgerSession) => {
      if (!canEditRef.current || !roomRef.current) return;

      // 200ms debounce: swift live synchronization while avoiding keystroke spam
      if (syncTimeoutRef.current) {
        clearTimeout(syncTimeoutRef.current);
      }
      syncTimeoutRef.current = setTimeout(() => {
        updateRoomSessionRef.current(session);
      }, 200);
    },
    []
  );

  // Cleanup debounce on unmount
  useEffect(() => {
    return () => {
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
    };
  }, []);

  const handleCopyCode = () => {
    if (!room) return;
    navigator.clipboard.writeText(room.room_code);
    toast({ title: "Copied!", description: `Room code ${room.room_code} copied to clipboard.` });
  };

  const handleOpenShareDialog = async () => {
    setShareAccessType("readonly");
    setCopiedLink(false);
    setIsShareOpen(true);

    if (canEdit && room && !room.write_key) {
      setIsGeneratingKey(true);
      await ensureWriteKey();
      setIsGeneratingKey(false);
    }
  };

  const handleSelectAccessType = async (mode: "readonly" | "write") => {
    if (mode === "write" && !canEdit) return;
    setShareAccessType(mode);
    setCopiedLink(false);

    if (mode === "write" && room && !room.write_key) {
      setIsGeneratingKey(true);
      await ensureWriteKey();
      setIsGeneratingKey(false);
    }
  };

  const getShareUrl = (): string => {
    if (!room) return "";
    const base = `${window.location.origin}/poker/ledger/room/${room.room_code}`;
    if (shareAccessType === "write" && canEdit && room.write_key) {
      return `${base}?access=write&key=${encodeURIComponent(room.write_key)}`;
    }
    return base;
  };

  const handleCopyShareUrl = async () => {
    const url = getShareUrl();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
      toast({
        title:
          shareAccessType === "write"
            ? "Write-Access Link Copied!"
            : "Read-Only Link Copied!",
        description:
          shareAccessType === "write"
            ? "Anyone with this link can view AND update players, buy-ins, and cash-outs."
            : "Anyone with this link can only view the live poker ledger.",
      });
    } catch {
      toast({ title: "Copy failed", description: "Please copy the link manually.", variant: "destructive" });
    }
  };

  const handleNativeShare = () => {
    if (!room) return;
    const url = getShareUrl();
    if (!url) return;
    const isWrite = shareAccessType === "write" && canEdit && Boolean(room.write_key);

    if (navigator.share) {
      navigator
        .share({
          title: `Join ${room.room_name}`,
          text: isWrite
            ? `Join & edit the live poker ledger: ${room.room_name}`
            : `Watch the live poker ledger (view only): ${room.room_name}`,
          url,
        })
        .catch(() => {
          handleCopyShareUrl();
        });
    } else {
      handleCopyShareUrl();
    }
  };

  const handleLeave = () => {
    leaveRoom();
    navigate("/poker/ledger");
  };

  // Loading state
  if (isLoading && !room) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center space-y-3">
          <Loader2 className="w-8 h-8 animate-spin text-red-500 mx-auto" />
          <p className="text-sm text-muted-foreground">Joining room...</p>
        </div>
      </div>
    );
  }

  // Error state / Room not found
  if (hasJoined && !room && !isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center px-4">
        <div className="text-center space-y-4 max-w-sm">
          <div className="p-4 rounded-2xl bg-red-500/10 text-red-500 mx-auto w-fit">
            <AlertTriangle className="w-10 h-10" />
          </div>
          <h2 className="text-xl font-bold text-foreground">Room Not Found</h2>
          <p className="text-sm text-muted-foreground">
            No room with code <span className="font-mono font-bold">{roomCode}</span> exists.
            It may have been deleted or the code is incorrect.
          </p>
          <Button onClick={() => navigate("/poker/ledger")} className="gap-2">
            <ArrowLeft className="w-4 h-4" />
            Back to Lobby
          </Button>
        </div>
      </div>
    );
  }

  if (!room) return null;

  const shareUrl = getShareUrl();

  return (
    <div className="relative min-h-screen bg-background">
      {/* Room status banner */}
      <div
        className={cn(
          "sticky top-0 z-50 px-3 py-2 flex items-center justify-between gap-2 border-b backdrop-blur-md",
          isCreator
            ? "bg-red-50/90 dark:bg-red-950/40 border-red-200 dark:border-red-500/30"
            : hasWriteAccess
            ? "bg-emerald-50/90 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-500/30"
            : "bg-blue-50/90 dark:bg-blue-950/40 border-blue-200 dark:border-blue-500/30"
        )}
      >
        <div className="flex items-center gap-2 min-w-0">
          {/* Connection indicator */}
          <div
            className={cn(
              "w-2 h-2 rounded-full shrink-0",
              isConnected ? "bg-emerald-500 animate-pulse" : "bg-red-500"
            )}
          />
          <span className="text-xs font-semibold text-foreground truncate">
            {room.room_name}
          </span>
          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-black/5 dark:bg-white/10 text-muted-foreground shrink-0">
            {room.room_code}
          </span>
          {isCreator ? (
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-700 dark:text-amber-400 shrink-0">
              <Shield className="w-3 h-3" /> Host
            </span>
          ) : hasWriteAccess ? (
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400 shrink-0">
              <Pencil className="w-3 h-3" /> Editor
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-700 dark:text-blue-400 shrink-0">
              <Eye className="w-3 h-3" /> Viewer
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={handleCopyCode}
            className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
            title="Copy room code"
          >
            <Copy className="w-3.5 h-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleOpenShareDialog}
            className="h-7 px-2 gap-1 text-muted-foreground hover:text-foreground"
            title="Share room link (Read-Only or Write Access)"
          >
            <Share2 className="w-3.5 h-3.5" />
            <span className="text-[11px] font-medium">Share</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleLeave}
            className="h-7 px-2 text-[10px] text-muted-foreground hover:text-foreground"
          >
            Leave
          </Button>
        </div>
      </div>

      {/* Role notice overlay */}
      {!isCreator && !hasWriteAccess && (
        <div className="sticky top-[41px] z-40 px-3 py-1.5 bg-blue-100/80 dark:bg-blue-900/30 border-b border-blue-200 dark:border-blue-500/20 text-center">
          <p className="text-[11px] text-blue-800 dark:text-blue-300 font-medium">
            <Eye className="w-3 h-3 inline mr-1" />
            You're viewing this room in read-only mode. Only users with write access can make changes.
          </p>
        </div>
      )}

      {!isCreator && hasWriteAccess && (
        <div className="sticky top-[41px] z-40 px-3 py-1.5 bg-emerald-100/80 dark:bg-emerald-900/30 border-b border-emerald-200 dark:border-emerald-500/20 text-center">
          <p className="text-[11px] text-emerald-800 dark:text-emerald-300 font-medium">
            <Pencil className="w-3 h-3 inline mr-1" />
            Write Access enabled — you can update players, buy-ins, cash-outs & settlements live.
          </p>
        </div>
      )}

      {/* Share Link Modal with Read-Only vs Write Access choice */}
      <Dialog open={isShareOpen} onOpenChange={setIsShareOpen}>
        <DialogContent className="sm:max-w-[430px] w-[94vw] rounded-2xl z-[100]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-lg">
              <Share2 className="w-5 h-5 text-red-500" />
              Share "{room.room_name}"
            </DialogTitle>
            <DialogDescription className="text-xs">
              Choose what permission level recipients get when they open this link.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            {/* Access Level Options */}
            <div className="grid grid-cols-1 gap-2.5">
              {/* Read-Only Option */}
              <button
                type="button"
                onClick={() => handleSelectAccessType("readonly")}
                className={cn(
                  "w-full text-left rounded-xl p-3.5 border-2 transition-all flex items-start gap-3",
                  shareAccessType === "readonly"
                    ? "border-blue-500 bg-blue-50/70 dark:bg-blue-950/30 shadow-sm"
                    : "border-border/60 hover:border-blue-400/50 bg-muted/20"
                )}
              >
                <div className="p-2 rounded-lg bg-blue-500/15 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5">
                  <Eye className="w-4 h-4" />
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm text-foreground">Read-Only Access</span>
                    <span
                      className={cn(
                        "text-[10px] font-semibold px-2 py-0.5 rounded-full",
                        shareAccessType === "readonly"
                          ? "bg-blue-600 text-white"
                          : "bg-muted text-muted-foreground"
                      )}
                    >
                      View Only
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Recipients can watch live chip counts, buy-ins, and settlements, but cannot edit anything.
                  </p>
                </div>
              </button>

              {/* Write Access Option */}
              <button
                type="button"
                disabled={!canEdit}
                onClick={() => handleSelectAccessType("write")}
                className={cn(
                  "w-full text-left rounded-xl p-3.5 border-2 transition-all flex items-start gap-3",
                  !canEdit && "opacity-55 cursor-not-allowed",
                  shareAccessType === "write"
                    ? "border-emerald-500 bg-emerald-50/70 dark:bg-emerald-950/30 shadow-sm"
                    : "border-border/60 hover:border-emerald-400/50 bg-muted/20"
                )}
              >
                <div className="p-2 rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5">
                  {canEdit ? <Pencil className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm text-foreground">Write Access</span>
                    <span
                      className={cn(
                        "text-[10px] font-semibold px-2 py-0.5 rounded-full",
                        !canEdit
                          ? "bg-muted text-muted-foreground"
                          : shareAccessType === "write"
                          ? "bg-emerald-600 text-white"
                          : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                      )}
                    >
                      {canEdit ? "Can Edit" : "Editors Only"}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {canEdit
                      ? "Recipients with this link can add players and update buy-ins, cash-outs, and settlements."
                      : "You are in read-only mode, so you can only share a read-only link."}
                  </p>
                </div>
              </button>
            </div>

            {/* Generated URL Preview */}
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                <span>
                  {shareAccessType === "write"
                    ? "Write-Access Link Ready"
                    : "Read-Only Link Ready"}
                </span>
                <span className="font-mono">Code: {room.room_code}</span>
              </div>
              <div className="rounded-xl border border-border/70 bg-muted/40 px-3 py-2.5 text-[11px] font-mono text-foreground break-all select-all">
                {isGeneratingKey && shareAccessType === "write" ? (
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Generating secure write link...
                  </span>
                ) : (
                  shareUrl
                )}
              </div>
            </div>

            {/* Action buttons */}
            <div className="flex items-center gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                disabled={isGeneratingKey && shareAccessType === "write"}
                onClick={handleCopyShareUrl}
                className="flex-1 h-10 text-xs font-semibold gap-1.5 rounded-xl"
              >
                {copiedLink ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-500" />
                    Copied!
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copy {shareAccessType === "write" ? "Write Link" : "Read-Only Link"}
                  </>
                )}
              </Button>
              <Button
                type="button"
                disabled={isGeneratingKey && shareAccessType === "write"}
                onClick={handleNativeShare}
                className={cn(
                  "flex-1 h-10 text-xs font-semibold gap-1.5 rounded-xl text-white",
                  shareAccessType === "write"
                    ? "bg-emerald-600 hover:bg-emerald-700"
                    : "bg-blue-600 hover:bg-blue-700"
                )}
              >
                <Share2 className="w-3.5 h-3.5" />
                Share Link
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* The actual PokerLedger, with room props */}
      <PokerLedger
        roomMode={true}
        isRoomCreator={isCreator}
        canEditRoom={canEdit}
        roomSession={room.session_data}
        onRoomSessionChange={handleSessionChange}
        roomCode={room.room_code}
        roomName={room.room_name}
      />
    </div>
  );
};

export default PokerLedgerRoom;
