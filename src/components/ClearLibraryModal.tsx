import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  FolderOpen,
  Loader2,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import {
  auth,
  clearAllUserFirestoreData,
  getAccessToken,
  getFirebaseIdToken,
  googleSignIn,
} from '../utils/googleAuth';
import { clearAllSignatureClipBlobs } from '../utils/signatureClipStore';

interface ClearLibraryModalProps {
  isOpen: boolean;
  folderName: string;
  onClose: () => void;
  onCleared: (summaryMessage: string) => void;
}

interface DryRunPreview {
  found: boolean;
  folderName: string;
  itemCount: number;
  folderCount: number;
  fileCount: number;
  items: Array<{ id: string; name: string; isFolder: boolean }>;
}

export const ClearLibraryModal: React.FC<ClearLibraryModalProps> = ({
  isOpen,
  folderName,
  onClose,
  onCleared,
}) => {
  const [isLoadingPreview, setIsLoadingPreview] = useState<boolean>(false);
  const [isClearing, setIsClearing] = useState<boolean>(false);
  const [permanentDelete, setPermanentDelete] = useState<boolean>(true);
  const [preview, setPreview] = useState<DryRunPreview | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setIsLoadingPreview(true);
    setErrorMsg(null);
    setPreview(null);

    (async () => {
      try {
        let token = await getAccessToken();
        if (!token) {
          const authRes = await googleSignIn();
          token = authRes?.accessToken || null;
        }
        if (!token) {
          throw new Error(
            'Google Drive authorization is required to inspect your library folder.'
          );
        }

        const res = await fetch('/api/drive/clear-library-contents', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            folderName: folderName.trim() || 'PodCut Studio Library',
            dryRun: true,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(
            data.error || 'Could not inspect Google Drive library contents.'
          );
        }
        if (!cancelled) {
          setPreview({
            found: Boolean(data.found),
            folderName: String(
              data.folderName || folderName || 'PodCut Studio Library'
            ),
            itemCount: Number(data.itemCount) || 0,
            folderCount: Number(data.folderCount) || 0,
            fileCount: Number(data.fileCount) || 0,
            items: Array.isArray(data.items) ? data.items : [],
          });
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Unable to preview library contents.'
          );
        }
      } finally {
        if (!cancelled) setIsLoadingPreview(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isOpen, folderName]);

  const handleConfirmClear = async () => {
    setIsClearing(true);
    setErrorMsg(null);
    try {
      let token = await getAccessToken();
      if (!token) {
        const authRes = await googleSignIn();
        token = authRes?.accessToken || null;
      }
      if (!token) {
        throw new Error(
          'Google Drive sign-in is required to clear your library.'
        );
      }

      const firebaseIdToken = await getFirebaseIdToken();
      const targetName =
        preview?.folderName || folderName.trim() || 'PodCut Studio Library';

      const res = await fetch('/api/drive/clear-library-contents', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          folderName: targetName,
          dryRun: false,
          permanent: permanentDelete,
          clearServerJobs: true,
          firebaseIdToken: firebaseIdToken || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(
          data.error || 'Failed to clear Google Drive library contents.'
        );
      }

      let firestoreSummary = '';
      if (auth.currentUser?.uid) {
        const deleted = await clearAllUserFirestoreData(auth.currentUser.uid);
        firestoreSummary = ` Cleared ${deleted.deletedJobs} job(s), ${deleted.deletedSignatures} ad signature(s), and ${deleted.deletedFeeds} RSS feed(s).`;
      }
      await clearAllSignatureClipBlobs();

      const removedCount = Number(data.removedCount) || 0;
      onCleared(
        `Cleared ${removedCount} item(s) inside "/${targetName}" on Google Drive.${firestoreSummary}`
      );
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Failed to clear PodCut Studio library.'
      );
    } finally {
      setIsClearing(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-[#120524]/92 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
      <div className="mx-auto my-2 sm:my-6 max-w-lg w-full rounded-xl bg-[#2e1450] border border-red-500/60 p-4 sm:p-6 space-y-4 shadow-2xl shadow-[#0e031c]/90 overflow-x-hidden">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300 shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-display text-lg font-bold text-purple-50">
                Clear PodCut Studio Library &amp; Saved Data
              </h3>
              <p className="text-xs text-purple-200/80 mt-1">
                This clears everything inside{' '}
                <code className="text-amber-300">
                  /{folderName.trim() || 'PodCut Studio Library'}
                </code>{' '}
                on Google Drive, plus your saved jobs, ad signatures, and RSS
                feeds in Firestore.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isClearing}
            className="min-w-[44px] min-h-[44px] rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-200 flex items-center justify-center shrink-0"
            aria-label="Close Clear Library modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-lg bg-red-950/70 border border-red-700 text-xs text-red-100 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {isLoadingPreview ? (
          <div className="p-6 rounded-xl bg-[#17072b] border border-[#532b88] text-center space-y-2">
            <Loader2 className="w-6 h-6 animate-spin text-amber-400 mx-auto" />
            <p className="text-xs text-purple-200">
              Inspecting Google Drive library folder...
            </p>
          </div>
        ) : preview ? (
          <div className="p-3.5 rounded-xl bg-[#17072b] border border-[#532b88] space-y-2.5 text-xs">
            <div className="flex items-center justify-between font-mono">
              <span className="text-purple-200/80">Drive Library Folder:</span>
              <strong className="text-amber-300">/{preview.folderName}</strong>
            </div>
            <div className="flex items-center justify-between font-mono">
              <span className="text-purple-200/80">Items to Remove:</span>
              <strong className="text-red-300">
                {preview.itemCount} top-level item(s) ({preview.folderCount}{' '}
                folder(s), {preview.fileCount} file(s))
              </strong>
            </div>

            {preview.items.length > 0 && (
              <div className="max-h-36 overflow-y-auto pt-2 border-t border-[#3b1b66] space-y-1">
                {preview.items.slice(0, 20).map((it) => (
                  <div
                    key={it.id}
                    className="flex items-center gap-2 font-mono text-[11px] text-purple-200"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span className="truncate">{it.name}</span>
                  </div>
                ))}
                {preview.items.length > 20 && (
                  <div className="text-[11px] font-mono text-purple-300/75">
                    ...and {preview.items.length - 20} more item(s)
                  </div>
                )}
              </div>
            )}
          </div>
        ) : null}

        <label className="flex items-start gap-2.5 p-3 rounded-lg bg-[#230e40] border border-[#532b88] cursor-pointer text-xs text-purple-100">
          <input
            type="checkbox"
            checked={permanentDelete}
            onChange={(e) => setPermanentDelete(e.target.checked)}
            className="w-5 h-5 accent-red-500 mt-0.5 shrink-0"
          />
          <span>
            <strong>Permanently delete</strong> Drive files (uncheck to move
            them to Google Drive Trash instead)
          </span>
        </label>

        <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isClearing}
            className="min-h-[44px] px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] text-xs font-semibold text-purple-100"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirmClear}
            disabled={isLoadingPreview || isClearing}
            className="min-h-[44px] px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-xs font-bold text-white flex items-center gap-1.5"
          >
            {isClearing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Clearing Library...</span>
              </>
            ) : (
              <>
                <Trash2 className="w-4 h-4" />
                <span>Confirm &amp; Clear Everything</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
