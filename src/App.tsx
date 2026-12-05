import React, { useCallback, useEffect, useState } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import {
  Fingerprint,
  HardDrive,
  LogOut,
  Rss,
  Scissors,
  Type,
} from 'lucide-react';
import { AdSignatureLibraryPanel } from './components/AdSignatureLibraryPanel';
import { DriveBatchPanel } from './components/DriveBatchPanel';
import { RssFeedsPanel } from './components/RssFeedsPanel';
import { ActiveTab, AiModelMode } from './types/podcast';
import { auth, googleSignIn, logout } from './utils/googleAuth';

const NAV_TABS: Array<{
  id: ActiveTab;
  label: string;
  shortLabel: string;
  icon: 'drive' | 'signatures' | 'rss';
}> = [
  {
    id: 'drive-batch',
    label: 'Drive Batch & Pipeline',
    shortLabel: 'Drive Batch',
    icon: 'drive',
  },
  {
    id: 'signatures',
    label: 'Ad Signatures',
    shortLabel: 'Signatures',
    icon: 'signatures',
  },
  {
    id: 'rss',
    label: 'Custom RSS & OPML',
    shortLabel: 'RSS Feeds',
    icon: 'rss',
  },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('drive-batch');
  const [outputFolderName, setOutputFolderName] = useState<string>(
    'PodCut Studio Library'
  );
  const [user, setUser] = useState<User | null>(auth.currentUser);
  const [isAuthBusy, setIsAuthBusy] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [textScale, setTextScale] = useState<'normal' | 'lg' | 'xl'>(() => {
    if (typeof window === 'undefined') return 'lg';
    const saved = window.localStorage.getItem('podcut_text_scale');
    if (saved === 'normal' || saved === 'lg' || saved === 'xl') {
      return saved;
    }
    return 'lg';
  });

  const [aiModelMode, setAiModelMode] = useState<AiModelMode>(() => {
    if (typeof window === 'undefined') return 'balanced';
    const saved = window.localStorage.getItem('podcut_ai_model_mode');
    if (saved === 'flash-lite' || saved === 'groq') return saved;
    return 'balanced';
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('podcut_ai_model_mode', aiModelMode);
    } catch {
      // ignore storage errors
    }
  }, [aiModelMode]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('text-scale-lg', 'text-scale-xl');
    if (textScale === 'lg') {
      root.classList.add('text-scale-lg');
    } else if (textScale === 'xl') {
      root.classList.add('text-scale-xl');
    }
    try {
      window.localStorage.setItem('podcut_text_scale', textScale);
    } catch {
      // ignore storage errors
    }
  }, [textScale]);

  const cycleTextScale = useCallback(() => {
    setTextScale((prev) =>
      prev === 'normal' ? 'lg' : prev === 'lg' ? 'xl' : 'normal'
    );
  }, []);

  const handleSignIn = async () => {
    setIsAuthBusy(true);
    setAuthError(null);
    try {
      await googleSignIn();
    } catch (err: unknown) {
      setAuthError(
        err instanceof Error
          ? err.message
          : 'Google Sign-In could not complete. Please allow popups and try again.'
      );
    } finally {
      setIsAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    setIsAuthBusy(true);
    try {
      await logout();
    } finally {
      setIsAuthBusy(false);
    }
  };

  const textScaleLabel =
    textScale === 'xl' ? 'XL' : textScale === 'lg' ? 'Large' : 'Normal';

  return (
    <div className="min-h-screen bg-[#220d3b] text-[#fcfaff] flex flex-col">
      {/* Compact Sticky Mobile-First Studio Header */}
      <header className="sticky top-0 z-40 bg-[#17072b]/95 backdrop-blur-md border-b border-[#532b88]">
        <div className="max-w-6xl mx-auto px-3 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          {/* Brand */}
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-amber-500 text-[#140526] flex items-center justify-center shrink-0 shadow-md shadow-amber-950/40">
              <Scissors className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display text-base sm:text-lg font-extrabold tracking-tight text-purple-50 leading-tight truncate">
                PodCut Studio
              </h1>
              <p className="text-[11px] font-mono text-amber-400/90 leading-tight truncate">
                Learn-First Podcast Ad Remover
              </p>
            </div>
          </div>

          {/* Right Controls: Low-Vision Text Scaler + Auth */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={cycleTextScale}
              title="Cycle text size (Normal / Large / XL)"
              className="min-h-[44px] px-3 py-2 rounded-lg bg-[#2e1450] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-mono font-semibold text-purple-100 flex items-center gap-1.5 transition-colors"
            >
              <Type className="w-4 h-4 text-amber-400 shrink-0" />
              <span>Aa: {textScaleLabel}</span>
            </button>

            {user ? (
              <div className="flex items-center gap-2">
                <span className="hidden md:inline-block max-w-[160px] truncate text-xs font-mono text-purple-200 px-2.5 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88]">
                  {user.displayName || user.email}
                </span>
                <button
                  type="button"
                  onClick={handleSignOut}
                  disabled={isAuthBusy}
                  title="Sign out"
                  className="min-h-[44px] px-3 py-2 rounded-lg bg-[#2e1450] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-200 flex items-center gap-1.5"
                >
                  <LogOut className="w-4 h-4 shrink-0" />
                  <span className="hidden sm:inline">Sign Out</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleSignIn}
                disabled={isAuthBusy}
                className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold transition-colors"
              >
                {isAuthBusy ? 'Signing In...' : 'Sign In'}
              </button>
            )}
          </div>
        </div>

        {/* 3-Tab Navigation Bar */}
        <nav
          aria-label="Primary Workspace"
          className="max-w-6xl mx-auto px-3 sm:px-6 pb-2.5 grid grid-cols-3 gap-2"
        >
          {NAV_TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            const IconComp =
              tab.icon === 'drive'
                ? HardDrive
                : tab.icon === 'signatures'
                ? Fingerprint
                : Rss;

            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`min-h-[44px] px-2.5 sm:px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold flex items-center justify-center gap-2 border transition-colors ${
                  isActive
                    ? 'bg-amber-500 text-[#140526] border-amber-400 font-bold shadow-sm'
                    : 'bg-[#2e1450] hover:bg-[#3b1b66] text-purple-100 border-[#532b88]'
                }`}
              >
                <IconComp className="w-4 h-4 shrink-0" />
                <span className="sm:hidden truncate">{tab.shortLabel}</span>
                <span className="hidden sm:inline truncate">{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </header>

      {/* Active Workspace View */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-3 sm:px-6 py-5 sm:py-6 space-y-4">
        {authError && (
          <div className="px-4 py-3 rounded-lg bg-red-950/75 border border-red-700 text-xs text-red-100 flex items-start justify-between gap-3">
            <span>{authError}</span>
            <button
              type="button"
              onClick={() => setAuthError(null)}
              className="font-mono underline shrink-0 min-h-[44px] px-2"
            >
              Dismiss
            </button>
          </div>
        )}
        {activeTab === 'drive-batch' && (
          <DriveBatchPanel
            outputFolderName={outputFolderName}
            onOutputFolderNameChange={setOutputFolderName}
            aiModelMode={aiModelMode}
            onAiModelModeChange={setAiModelMode}
          />
        )}
        {activeTab === 'signatures' && (
          <AdSignatureLibraryPanel
            aiModelMode={aiModelMode}
            onAiModelModeChange={setAiModelMode}
          />
        )}
        {activeTab === 'rss' && (
          <RssFeedsPanel outputFolderName={outputFolderName} />
        )}
      </main>
    </div>
  );
}
