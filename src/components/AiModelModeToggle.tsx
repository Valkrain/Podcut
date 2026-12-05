import React from 'react';
import { Cpu, Radio, Zap } from 'lucide-react';
import { AiModelMode } from '../types/podcast';

interface AiModelModeToggleProps {
  mode: AiModelMode;
  onChange: (nextMode: AiModelMode) => void;
  compact?: boolean;
}

export const AiModelModeToggle: React.FC<AiModelModeToggleProps> = ({
  mode,
  onChange,
  compact = false,
}) => {
  return (
    <div
      className={`flex flex-col ${
        compact ? 'gap-1.5' : 'sm:flex-row sm:items-center gap-2.5 sm:gap-3'
      }`}
    >
      <span className="text-xs font-mono text-purple-200/80 shrink-0">
        AI Detection Engine:
      </span>

      <div
        role="group"
        aria-label="AI Detection Engine"
        className="inline-flex flex-wrap sm:flex-nowrap items-center gap-1 p-1 rounded-lg bg-[#17072b] border border-[#6b35b3] w-fit"
      >
        <button
          type="button"
          onClick={() => onChange('balanced')}
          aria-pressed={mode === 'balanced'}
          className={`min-h-[44px] px-3.5 py-2 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
            mode === 'balanced'
              ? 'bg-amber-500 text-[#140526] font-bold shadow-sm'
              : 'text-purple-200/85 hover:text-purple-50 hover:bg-[#230e40]'
          }`}
        >
          <Cpu className="w-3.5 h-3.5 shrink-0" />
          <span>Gemini 4 + Flash-Lite</span>
        </button>

        <button
          type="button"
          onClick={() => onChange('flash-lite')}
          aria-pressed={mode === 'flash-lite'}
          className={`min-h-[44px] px-3.5 py-2 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
            mode === 'flash-lite'
              ? 'bg-emerald-400 text-[#10261c] font-bold shadow-sm'
              : 'text-purple-200/85 hover:text-purple-50 hover:bg-[#230e40]'
          }`}
        >
          <Zap className="w-3.5 h-3.5 shrink-0" />
          <span>Flash-Lite Only</span>
        </button>

        <button
          type="button"
          onClick={() => onChange('groq')}
          aria-pressed={mode === 'groq'}
          className={`min-h-[44px] px-3.5 py-2 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
            mode === 'groq'
              ? 'bg-sky-400 text-[#0c2233] font-bold shadow-sm'
              : 'text-purple-200/85 hover:text-purple-50 hover:bg-[#230e40]'
          }`}
        >
          <Radio className="w-3.5 h-3.5 shrink-0" />
          <span>Groq Whisper + Llama</span>
        </button>
      </div>

      <span className="text-xs text-purple-200/75 leading-snug">
        {mode === 'groq'
          ? 'Uses Groq Whisper Turbo + Llama 3.3 directly (requires GROQ_API_KEY in Settings > Secrets; also acts as automatic fallback when Gemini quotas run out).'
          : mode === 'flash-lite'
          ? 'Routes Pass 1, Pass 2 zoom & audits to Flash-Lite first (with automatic Groq fallback if GROQ_API_KEY is set).'
          : 'Uses Flash-Lite for full sweeps and Gemini 4 for edge zoom & audits (with automatic Groq fallback if GROQ_API_KEY is set).'}
      </span>
    </div>
  );
};

