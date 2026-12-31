'use client';

import { LayoutGrid, Mic, MicOff, Monitor, Plus, Sparkles } from 'lucide-react';
import type { WorkspaceSession } from '../api/auth-client';

export default function VoiceFirstStage({
  session,
  voiceActive,
  voicePhaseLabel,
  lastTranscript,
  lastAssistantReply,
  onToggleVoice,
  onQuickPrompt,
  onSwitchToStudio,
  onOpenLiveBrowser,
  onOpenConnections,
}: {
  session: WorkspaceSession;
  voiceActive: boolean;
  voicePhaseLabel: string;
  lastTranscript?: string;
  lastAssistantReply?: string;
  onToggleVoice: () => void;
  onQuickPrompt: (prompt: string) => void;
  onSwitchToStudio: () => void;
  onOpenLiveBrowser: () => void;
  onOpenConnections: () => void;
}) {
  const platforms = session.connectedPlatforms;

  return (
    <section
      aria-label="Voice Mode Studio"
      className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-4 py-10 text-center"
    >
      {/* Subtle connected platforms bar */}
      <div className="mb-8 flex flex-wrap items-center justify-center gap-2">
        {platforms.map((platform) => (
          <span
            key={platform}
            className="rounded-full border border-[#06b6d4]/40 bg-[#06b6d4]/10 px-3 py-1 text-xs font-medium capitalize text-[#0f172a]"
          >
            {platform}
          </span>
        ))}
        <button
          type="button"
          onClick={onOpenConnections}
          className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-full border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#475569] transition-colors hover:border-[#06b6d4] hover:text-[#0f172a]"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Connect account
        </button>
      </div>

      {/* Serene Voice Orb centerpiece */}
      <p className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#64748b]">
        Voice Mode
      </p>
      <h1 className="mt-2 text-[28px] font-semibold leading-9 tracking-[-0.02em] text-[#0f172a]">
        {voiceActive ? voicePhaseLabel : `What should we automate, ${session.user?.name?.split(' ')[0] || 'operator'}?`}
      </h1>
      <p className="mt-2 max-w-md text-sm leading-6 text-[#475569]">
        Speak naturally to manage LinkedIn, X, and Instagram together. Switch to Studio anytime for the canvas, live browser, and chat.
      </p>

      <div className="relative my-10 flex items-center justify-center">
        {voiceActive && (
          <span
            aria-hidden="true"
            className="absolute size-44 rounded-full bg-[#06b6d4]/15 motion-safe:animate-ping"
          />
        )}
        <button
          type="button"
          onClick={onToggleVoice}
          aria-pressed={voiceActive}
          aria-label={voiceActive ? 'Stop voice session' : 'Start voice session'}
          className={`relative flex size-36 cursor-pointer flex-col items-center justify-center gap-2 rounded-full border-2 transition-all duration-200 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#06b6d4] ${
            voiceActive
              ? 'border-[#06b6d4] bg-[#06b6d4] text-white shadow-[0_12px_40px_rgba(6,182,212,0.28)]'
              : 'border-[#e2e8f0] bg-[#0f172a] text-white hover:scale-[1.02] hover:border-[#06b6d4] hover:shadow-[0_8px_32px_rgba(0,0,0,0.12)]'
          }`}
        >
          {voiceActive ? (
            <MicOff className="size-8" aria-hidden="true" />
          ) : (
            <Mic className="size-8" aria-hidden="true" />
          )}
          <span className="font-mono text-[11px] font-medium uppercase tracking-[0.08em]">
            {voiceActive ? 'Stop' : 'Speak'}
          </span>
        </button>
      </div>

      {/* Live transcript / response card */}
      {(lastTranscript || lastAssistantReply) && (
        <div className="mb-6 w-full max-w-xl rounded-2xl border border-[#e2e8f0] bg-white p-4 text-left">
          {lastTranscript && (
            <p className="text-xs text-[#64748b]">
              <span className="mr-1.5 font-mono uppercase">You:</span>
              {lastTranscript}
            </p>
          )}
          {lastAssistantReply && (
            <p className="mt-1.5 text-sm leading-6 text-[#0f172a]">{lastAssistantReply}</p>
          )}
        </div>
      )}

      {/* Quick voice intents */}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {[
          'Audit my LinkedIn profile',
          'Draft a post across LinkedIn and X',
          'Check my connected social accounts',
        ].map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => onQuickPrompt(prompt)}
            className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-full border border-[#e2e8f0] bg-white px-4 text-xs font-medium text-[#475569] transition-colors hover:border-[#06b6d4] hover:text-[#0f172a]"
          >
            <Sparkles className="size-3.5 text-[#06b6d4]" aria-hidden="true" />
            {prompt}
          </button>
        ))}
      </div>

      {/* Direct view switchers */}
      <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
        <button
          type="button"
          onClick={onSwitchToStudio}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-[#e2e8f0] bg-white px-4 text-xs font-semibold text-[#0f172a] transition-colors hover:bg-[#f8fafc]"
        >
          <LayoutGrid className="size-4" aria-hidden="true" />
          Open Studio (Canvas + Chat)
        </button>
        <button
          type="button"
          onClick={onOpenLiveBrowser}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-[#e2e8f0] bg-white px-4 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#f8fafc] hover:text-[#0f172a]"
        >
          <Monitor className="size-4" aria-hidden="true" />
          Inspect Live Browser
        </button>
      </div>
    </section>
  );
}
