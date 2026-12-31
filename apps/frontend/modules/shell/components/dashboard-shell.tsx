'use client';

import { LayoutGrid, MessageSquare, Mic, Monitor } from 'lucide-react';
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { LinkedInIcon, TwitterIcon } from '@/components/svgs';
import { CareerStudio } from '@/modules/career';
import {
  authClient,
  type BrowserTab,
  type CanvasViewMode,
  type Connector,
  ConnectorOnboarding,
  fetchWorkspaceSession,
  VoiceFirstStage,
  WorkspaceCanvasStage,
  WorkspaceEntryGate,
  type WorkspaceSession,
} from '@/modules/connections';
import { CraftsLibrary } from '@/modules/crafts';
import { LinkedInEditorialStudio } from '@/modules/editorial';
import {
  request as growthRequest,
  useGrowthExecutionProjection,
  useGrowthProfileWorkflow,
} from '@/modules/growth';
import { ActivityIntelligence } from '@/modules/intelligence';
import {
  collectRunSpeechUpdates,
  imageDataUrlFromBlob,
  matorAttachmentFileUrl,
  OperatorChatPanel,
  useMatorAiCall,
  useMatorChat,
  useVisualReviews,
  useVoiceOnlyPreference,
  useVoiceSession,
} from '@/modules/mator';
import type { ChatMessage } from '@/modules/pipeline';
import {
  appendVisualReviewStep,
  buildRunPayload,
  CheckpointDialog,
  DashboardHeader,
  type DashboardPane,
  PipelineWorkspace,
  type Platform,
  RunHistory,
  reviewSection,
  useDashboardNavigation,
  useOperatorCommands,
  useRunMonitor,
  useWorkflowWorkspace,
  validateReviewImage,
  workflows,
} from '@/modules/pipeline';
import { LinkedInResearchStudio } from '@/modules/research';
import { VisualReviewPanel } from '@/modules/reviews';
import { AccountHome, type SocialAccount } from '@/modules/settings';
import {
  DEFAULT_MOBILE_STUDIO_SURFACE,
  type MobileStudioSurface,
  resolveMobileStudioVisibility,
} from '../model/mobile-studio-surface';

export default function DashboardShell({
  initialPane = 'workspace',
}: {
  initialPane?: DashboardPane;
}) {
  const {
    pathname,
    pane,
    setPane,
    selectedCraftId,
    selectedCraftSlug,
    libraryView,
    navigate,
    navigatePane,
    navigateSubpage,
    navigateCraft,
    navigateCraftView,
  } = useDashboardNavigation(initialPane);
  const [activeConnector, setActiveConnector] = useState<Connector | null>(
    null,
  );
  const [connectorRequest, setConnectorRequest] = useState<string | null>(null);
  const [connectorOpenSignal, setConnectorOpenSignal] = useState(0);
  const [chatVisible, setChatVisible] = useState(true);
  const [workspaceSession, setWorkspaceSession] =
    useState<WorkspaceSession | null>(null);
  const [interfaceMode, setInterfaceMode] = useState<'voice' | 'studio'>(
    'voice',
  );
  const [canvasMode, setCanvasMode] = useState<CanvasViewMode>('artboard');
  const [liveBrowserTab, setLiveBrowserTab] = useState<BrowserTab>('linkedin');
  const [mobileStudioSurface, setMobileStudioSurface] =
    useState<MobileStudioSurface>(DEFAULT_MOBILE_STUDIO_SURFACE);
  const [configRequest, setConfigRequest] = useState(0);

  const reloadWorkspaceSession = useCallback(async () => {
    const next = await fetchWorkspaceSession();
    setWorkspaceSession(next);
  }, []);

  useEffect(() => {
    void reloadWorkspaceSession();
  }, [reloadWorkspaceSession]);
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [craftsRevision, setCraftsRevision] = useState(0);
  const [, setSelectedNode] = useState('inspect');
  const [scopeSection, setScopeSection] = useState('profile');

  const [runFormError, setRunFormError] = useState('');
  const setConversationRef = useRef<
    (next: ChatMessage[] | ((previous: ChatMessage[]) => ChatMessage[])) => void
  >(() => {});
  const {
    available,
    runs,
    active,
    events,
    checkpoint,
    checkpointError,
    inputReply,
    setInputReply,
    reviews,
    currentRunId,
    refresh,
    startMonitoredRun,
    selectRun,
    pauseRun,
    resumeRun,
    act,
    cancelRun,
  } = useRunMonitor(
    (text) =>
      setConversationRef.current((previous) => [
        ...previous,
        { id: Date.now(), sender: 'assistant', text },
      ]),
    (text) => setRunFormError(text),
  );
  const busy = Boolean(
    active &&
      ['running', 'paused', 'input-needed', 'approval-needed'].includes(
        active.state,
      ),
  );
  const {
    platform,
    setPlatform,
    handle,
    setHandle,
    action,
    setAction,
    form,
    setForm,
    workflowPlan,
    setWorkflowPlan,
    templatePlans,
    selectedGrowthTemplateId,
    setSelectedGrowthTemplateId,
    workspaceOpen,
    setWorkspaceOpen,
    savedWorkflows,
    beginNewWorkflow,
    openActionWorkflow,
    selectSavedWorkflow,
    closeWorkspace,
    activeWorkflow,
    setActiveWorkflow,
    loadingWorkflow,
    planDirty,
    setPlanDirty,
    planSaving,
    formDirty,
    saveWorkflowPlan,
    applyGrowthTemplate,
    applyTemplate,
    invalidateWorkflowSelection,
  } = useWorkflowWorkspace({ busy, setRunFormError });
  const workspaceGrowth = useGrowthProfileWorkflow(
    platform,
    selectedGrowthTemplateId,
    activeConnector?.status === 'connected' &&
      activeConnector.platform === 'linkedin'
      ? activeConnector.id
      : undefined,
  );
  const { projection: workspaceExecution, error: workspaceJournalError } =
    useGrowthExecutionProjection(workspaceGrowth.run);

  async function submitWorkspaceCheckpoint(
    runId: string,
    checkpointId: string,
    type: 'decision' | 'input',
    payload: { approved: boolean } | { value: string },
  ) {
    const child = workspaceGrowth.run?.currentChild;
    if (
      !child ||
      child.id !== runId ||
      child.checkpoint?.id !== checkpointId ||
      (type === 'decision' && child.state !== 'approval-needed') ||
      (type === 'input' && child.state !== 'input-needed')
    )
      throw Error('Checkpoint is no longer pending for this workspace');
    await workspaceGrowth.mutate(() =>
      growthRequest(
        '/api/runs/' + encodeURIComponent(runId) + '/' + type,
        'POST',
        {
          checkpointId,
          ...payload,
        },
      ),
    );
  }

  function selectSocialAccount(account: SocialAccount) {
    setConnectorRequest(account.id);
    setConnectorOpenSignal((value) => value + 1);
  }
  const selected =
    workflows[platform].find((workflow) => workflow.id === action) ||
    workflows[platform][0];
  const normalizedHandle = handle.trim().replace(/^@/, '');
  const profilePage =
    activeConnector?.platform === platform &&
    activeConnector.handle.toLowerCase() === normalizedHandle.toLowerCase()
      ? activeConnector.profileUrl
      : '';
  const selectedPage =
    profilePage && platform === 'linkedin' && scopeSection !== 'profile'
      ? `${profilePage.replace(/\/$/, '')}/details/${scopeSection}/`
      : profilePage;
  const pageOptions =
    platform === 'linkedin'
      ? ['profile', 'experience', 'skills', 'projects', 'featured']
      : ['profile'];

  const connectorReady =
    activeConnector?.platform === platform &&
    activeConnector.status === 'connected';
  const PlatformIcon = platform === 'linkedin' ? LinkedInIcon : TwitterIcon;
  const platformLabel = platform === 'linkedin' ? 'LinkedIn' : 'X';
  const submitRef = useRef<(text: string, source: 'voice' | 'text') => void>(
    () => {},
  );
  const pendingAssetsRef = useRef(false);
  const voice = useVoiceSession({
    onFinal: (text) => submitRef.current(text, 'voice'),
  });
  const voiceOnly = useVoiceOnlyPreference();
  const callActiveRef = useRef(false);
  const voiceScopeRef = useRef<string | null>(null);
  const spokenRunRef = useRef<{ runId: string | null; seen: Set<number> }>({
    runId: null,
    seen: new Set(),
  });
  const activeWorkflowRef = useRef(activeWorkflow);
  activeWorkflowRef.current = activeWorkflow;
  const {
    message,
    setMessage,
    conversation,
    setConversation,
    chatNotice,
    send,
    sendCallTurn,
    sendMessage: sendMatorMessage,
    confirmStage,
    rejectStage,
    newConversation,
    switchConversation,
    restorePipeline,
    uploadForClarify,
    saveMarkers,
    attachmentPreviews,
    loading: matorLoading,
    settingsToggles,
    patchSettings,
    syncSettingsFromComposer,
    conversations: matorConversations,
    conversationMeta,
    events: matorEvents,
    incomplete,
    incompleteContinue,
    error: matorError,
    pending: matorPending,
  } = useMatorChat({
    workflowId: activeWorkflow?.id ?? null,
    ensureWorkflowId: async () => {
      if (activeWorkflowRef.current?.id) return activeWorkflowRef.current.id;
      const listed = await fetch('/api/workflows', { cache: 'no-store' });
      if (listed.ok) {
        const records = (await listed.json()) as Array<{ id?: string }>;
        const existing = records.find((item) => item.id);
        if (existing?.id) {
          setActiveWorkflow(existing as NonNullable<typeof activeWorkflow>);
          return existing.id;
        }
      }
      const saved = await saveWorkflowPlan();
      return saved.id;
    },
    onSpeakHow: (text) => {
      if (!callActiveRef.current) voice.speak(text);
    },
    onSpeakReply: (text) => {
      if (!callActiveRef.current) voice.speak(text);
    },
    voiceOnly,
  });

  const aiCall = useMatorAiCall({
    workflowId: activeWorkflow?.id ?? null,
    conversationId: conversationMeta?.id ?? null,
    voiceOnly,
    voice,
    sendTurn: sendCallTurn,
  });
  useEffect(() => {
    callActiveRef.current = aiCall.active;
  }, [aiCall.active]);

  // A reply from a previous workflow/thread must never be delivered in the new scope.
  useEffect(() => {
    const scope = `${activeWorkflow?.id ?? ''}:${conversationMeta?.id ?? ''}`;
    if (voiceScopeRef.current !== null && voiceScopeRef.current !== scope) {
      voice.cancelPendingTranscript();
    }
    voiceScopeRef.current = scope;
  }, [activeWorkflow?.id, conversationMeta?.id, voice]);

  // Runner SSE events, not the YAML plan, are the authority for spoken status.
  // Changes of run identity seed the history so navigating to an old run is silent.
  useEffect(() => {
    const tracker = spokenRunRef.current;
    if (!currentRunId) {
      tracker.runId = null;
      tracker.seen.clear();
      return;
    }
    if (tracker.runId !== currentRunId) {
      tracker.runId = currentRunId;
      tracker.seen = new Set(
        events
          .filter((item) => item.runId === currentRunId)
          .map((item) => item.id),
      );
      return;
    }
    const summaries = collectRunSpeechUpdates(
      events,
      currentRunId,
      tracker.seen,
    );
    if (
      voiceOnly &&
      !aiCall.active &&
      settingsToggles.howTtsEnabled &&
      summaries.length
    ) {
      voice.speak(summaries.join(' '));
    }
  }, [
    currentRunId,
    events,
    voiceOnly,
    aiCall.active,
    settingsToggles.howTtsEnabled,
    voice,
  ]);

  const {
    sendMessage: sendOperatorMessage,
    submitUtterance,
    confirmPending,
    pendingLabel: operatorPendingLabel,
    handleCraftCommand,
  } = useOperatorCommands({
    message,
    setMessage,
    setConversation,
    chatNotice,
    // Operator craft/memory replies may speak; Mator how TTS is separate via onSpeakHow.
    onSpeak: voice.speak,
    platform,
    accountId: activeConnector?.id ?? null,
    selectedCraftId,
    selectedPage,
    navigatePane,
    navigateCraft,
    setCraftsRevision,
    setSelectedNode,
    onStageWorkflow: openActionWorkflow,
  });
  useEffect(() => {
    setConversationRef.current = setConversation;
  }, [setConversation]);

  const routeUtterance = useCallback(
    (text: string, source: 'voice' | 'text') => {
      const request = text.trim();
      if (!request) return;
      // The text-mode mic only dictates. AI Call owns its separate turn loop.
      if (source === 'voice') {
        setMessage((current) =>
          [current.trim(), request].filter(Boolean).join(' '),
        );
        return;
      }
      // Never TTS the user transcript (voice or typed).
      if (
        request.startsWith('/craft') ||
        request === 'crafts' ||
        request === 'memory' ||
        request.startsWith('inspect')
      ) {
        submitUtterance(request, source);
        return;
      }
      // The call's microphone does not come through this text-input route.
      void send(request);
    },
    [send, setMessage, submitUtterance],
  );

  const sendMessage = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (matorPending) return;
    if (
      message.trim().startsWith('/craft') ||
      ['crafts', 'memory'].includes(message.trim()) ||
      message.trim().startsWith('inspect')
    ) {
      sendOperatorMessage(event);
      return;
    }
    sendMatorMessage(event);
  };

  const confirmChat = (eventId?: string) => {
    if (eventId)
      void confirmStage(eventId).then((ok) => {
        if (ok) void aiCall.approvalResolved(eventId, 'confirm');
      });
  };

  const rejectChat = (eventId?: string) => {
    if (eventId)
      void rejectStage(eventId).then((ok) => {
        if (ok) void aiCall.approvalResolved(eventId, 'reject');
      });
  };

  const restoreMatorPipelineUi = async () => {
    try {
      await restorePipeline(false);
    } catch (err) {
      const text = err instanceof Error ? err.message : '';
      if (/dirty|409|confirm/i.test(text)) {
        const ok =
          typeof window !== 'undefined' &&
          window.confirm(
            'Live pipeline has unsaved changes. Restore this conversation’s pipeline anyway?',
          );
        if (ok) await restorePipeline(true);
        return;
      }
      throw err;
    }
  };

  useEffect(() => {
    submitRef.current = routeUtterance;
  }, [routeUtterance]);
  const onConnectorSelect = useCallback(
    (account: Connector) => {
      if (account.platform !== 'linkedin') return;
      // Connecting or resyncing the same account must not discard a template
      // that the user already loaded and configured offline.
      const switchingAccount = Boolean(
        activeConnector?.id && activeConnector.id !== account.id,
      );
      const switchingPlatform = platform !== account.platform;
      setActiveConnector(account);
      setPlatform(account.platform);
      setHandle(account.handle);
      if (!switchingAccount && !switchingPlatform) return;
      // Switching identities or platforms intentionally resets any account-specific form.
      invalidateWorkflowSelection();
      setActiveWorkflow(null);
      setWorkspaceOpen(false);
      setSelectedGrowthTemplateId(null);
      setAction('audit');
      setForm({});
      setScopeSection('profile');
      setConnectorRequest(null);
    },
    [
      activeConnector,
      platform,
      invalidateWorkflowSelection,
      setAction,
      setActiveWorkflow,
      setWorkspaceOpen,
      setSelectedGrowthTemplateId,
      setForm,
      setHandle,
      setPlatform,
    ],
  );
  function choosePlatform(next: Platform) {
    invalidateWorkflowSelection();
    setActiveWorkflow(null);
    setWorkspaceOpen(false);
    setSelectedGrowthTemplateId(null);
    setPlatform(next);
    setAction('audit');
    setForm({});
    setScopeSection('profile');
    setActiveConnector(null);
    setHandle('');
  }
  function chooseAction(next: string) {
    void openActionWorkflow(next).catch((reason) => {
      const message =
        reason instanceof Error
          ? reason.message
          : 'Unable to load action workflow';
      setRunFormError(message);
      chatNotice(message);
    });
    navigatePane('workspace');
  }
  async function startRun() {
    if (!workspaceOpen || selectedGrowthTemplateId) {
      throw Error('Choose an executable workflow before starting a run');
    }
    const payload = buildRunPayload({
      loadingWorkflow,
      activeWorkflow,
      planDirty,
      formDirty,
      activeConnector,
      platform,
      action,
      workflowPlan,
      form,
      selectedPage,
      fields: selected.fields,
    });
    await startMonitoredRun(payload, action, platform);
  }
  async function launchRun() {
    setRunFormError('');
    try {
      await startRun();
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : 'Unable to start run';
      setRunFormError(detail);
      chatNotice(detail);
    }
  }
  /** Reads chat image bytes and guards the pipeline page scope for the review studio. */
  async function buildChatAnnotationSource(
    request: import('@/modules/mator/components/use-visual-reviews').ChatAnnotationRequest,
  ): Promise<{ imageDataUrl: string } | null> {
    if (!normalizedHandle.trim() || !selectedPage.trim()) {
      throw new Error(
        'Open a pipeline account page before annotating chat images as YAML reviews',
      );
    }
    if (request.file) {
      const invalid = validateReviewImage(request.file);
      if (invalid) throw new Error(invalid);
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === 'string') {
            resolve({ imageDataUrl: reader.result });
            return;
          }
          reject(new Error('Could not read the chosen image'));
        };
        reader.onerror = () =>
          reject(new Error('Could not read the chosen image'));
        reader.readAsDataURL(request.file!);
      });
    }
    if (request.attachmentId) {
      const response = await fetch(
        matorAttachmentFileUrl(request.attachmentId),
      );
      if (!response.ok) {
        throw new Error('Attachment bytes are unavailable for annotation');
      }
      const blob = await response.blob();
      const invalid = validateReviewImage({
        size: blob.size,
        type: blob.type || '',
      });
      if (invalid) throw new Error(invalid);
      return {
        imageDataUrl: await imageDataUrlFromBlob(blob, blob.type),
      };
    }
    throw new Error('Choose an image to annotate');
  }
  const {
    imageDraft,
    closeImageDraft,
    imageError,
    annotateCapture,
    annotateChatAsset,
    saveVisualReview,
    inspectReview,
    tagExistingReview,
    reviewImage,
  } = useVisualReviews({
    platform,
    annotateChatImage: buildChatAnnotationSource,
    onCaptureSection: setScopeSection,
    onSelectedNode: setSelectedNode,
    onReviewSaved: (id, annotationCount) => {
      setPlanDirty(true);
      setWorkflowPlan((previous) =>
        appendVisualReviewStep(previous, id, annotationCount),
      );
      setChatVisible(true);
      setConversation((previous) => [
        ...previous,
        {
          id: Date.now(),
          sender: 'assistant',
          text:
            'Tagged ' +
            annotationCount +
            ' annotation(s) to this image and workflow. Review ' +
            id +
            ' links each location to its selected action and optional comment. This is an operator-authored plan; no AI model or website action has run. Inspect the live page and explicitly approve any supported edit.',
        },
      ]);
    },
    onInspectReview: (review) => {
      choosePlatform(review.platform);
      setHandle(review.handle);
      setScopeSection(reviewSection(review.pageUrl));
      invalidateWorkflowSelection();
      setActiveWorkflow(null);
      setAction('audit-page');
      setSelectedNode('inspect');
      setConfigRequest((value) => value + 1);
      navigatePane('workspace');
    },
    onSelectReviewAccount: (review) => {
      choosePlatform(review.platform);
      setHandle(review.handle);
      setScopeSection(reviewSection(review.pageUrl));
    },
    refresh,
  });
  // Full YAML-driven annotation entry points for chat images. The studio
  // resolves with the created review id; linking to the chat asset happens
  // through the standard markers PATCH (evidence is the saved review).
  const annotateMatorDraft = async (file: File, note?: string) =>
    annotateChatAsset({ file, note });
  const annotateMatorAttachment = async (attachmentId: string, note?: string) =>
    annotateChatAsset({ attachmentId, note });
  const showChat =
    chatVisible &&
    pane !== 'profile' &&
    pane !== 'settings' &&
    pane !== 'resumes' &&
    (pane !== 'growth' || libraryView !== 'catalog');

  const handleSignOut = async () => {
    await authClient.signOut().catch(() => undefined);
    setInterfaceMode('voice');
    await reloadWorkspaceSession();
  };

  const handleOnboardingSocialSelect = async (
    _socialPlatform: 'linkedin' | 'x' | 'instagram',
  ) => {
    setInterfaceMode('voice');
    await reloadWorkspaceSession();
  };

  if (pane === 'workspace' && workspaceSession === null) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#f5f7f8] text-sm text-[#64748b]">
        Preparing your workspace...
      </div>
    );
  }

  if (
    pane === 'workspace' &&
    workspaceSession &&
    workspaceSession.onboardingStage !== 'ready'
  ) {
    return (
      <WorkspaceEntryGate
        session={workspaceSession}
        onAuthenticated={reloadWorkspaceSession}
        onPlatformSelected={handleOnboardingSocialSelect}
      />
    );
  }

  const activeChromeProfileKey =
    workspaceSession?.chromeProfileKey || 'acct-default';
  const isStudioWorkspace = pane === 'workspace' && interfaceMode === 'studio';
  const mobileVis = resolveMobileStudioVisibility(mobileStudioSurface);
  const lastUserMessage = [...conversation]
    .reverse()
    .find((m) => m.sender === 'user')?.text;
  const lastAssistantMessage = [...conversation]
    .reverse()
    .find((m) => m.sender === 'assistant')?.text;

  const modeSwitcher =
    pane === 'workspace' ? (
      <div
        role="tablist"
        aria-label="Workspace mode"
        className="inline-flex items-center rounded-xl bg-[#f1f5f9] p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={interfaceMode === 'voice'}
          onClick={() => setInterfaceMode('voice')}
          className={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-colors ${
            interfaceMode === 'voice'
              ? 'bg-white text-[#0f172a] shadow-xs'
              : 'text-[#64748b] hover:text-[#0f172a]'
          }`}
        >
          <Mic className="size-3.5" aria-hidden="true" />
          Voice
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={interfaceMode === 'studio'}
          onClick={() => setInterfaceMode('studio')}
          className={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-colors ${
            interfaceMode === 'studio'
              ? 'bg-white text-[#0f172a] shadow-xs'
              : 'text-[#64748b] hover:text-[#0f172a]'
          }`}
        >
          <LayoutGrid className="size-3.5" aria-hidden="true" />
          Studio
        </button>
      </div>
    ) : undefined;

  return (
    <div
      data-automate
      className="flex min-h-dvh flex-col bg-[#f5f7f8] font-sans text-slate-900 lg:fixed lg:inset-0 lg:z-40 lg:h-dvh lg:overflow-hidden"
    >
      <DashboardHeader
        available={available}
        onRefresh={() => {
          void refresh();
          void reloadWorkspaceSession();
        }}
        onOpenHistory={() => navigatePane('history')}
        onOpenAccount={() => navigatePane('profile')}
        centerSlot={modeSwitcher}
        authUser={workspaceSession?.user ?? null}
        onSignOut={workspaceSession?.authenticated ? handleSignOut : undefined}
      />
      {pane === 'workspace' && interfaceMode === 'voice' && workspaceSession ? (
        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <ConnectorOnboarding
            activeId={activeConnector?.id || null}
            onSelect={onConnectorSelect}
            requestedId={connectorRequest}
            onManageProfile={() =>
              navigateSubpage('/dashboard/profile/connections')
            }
            hideTrigger
            openSignal={connectorOpenSignal}
          />
          <VoiceFirstStage
            session={workspaceSession}
            voiceActive={aiCall.active || voice.listening}
            voicePhaseLabel={
              aiCall.active
                ? 'Voice session active'
                : voice.listening
                  ? 'Listening...'
                  : 'Ready to listen'
            }
            lastTranscript={lastUserMessage}
            lastAssistantReply={lastAssistantMessage}
            onToggleVoice={() => {
              if (aiCall.active) aiCall.end();
              else void aiCall.start();
            }}
            onQuickPrompt={(prompt) => {
              setMobileStudioSurface('chat');
              setInterfaceMode('studio');
              void send(prompt);
            }}
            onSwitchToStudio={() => {
              setMobileStudioSurface('chat');
              setInterfaceMode('studio');
            }}
            onOpenLiveBrowser={() => {
              setCanvasMode('live-browser');
              setMobileStudioSurface('live');
              setInterfaceMode('studio');
            }}
            onOpenConnections={() => {
              const nextMissing = (['linkedin', 'x', 'instagram'] as const).find(
                (p) => !workspaceSession.connectedPlatforms.includes(p),
              );
              setLiveBrowserTab(nextMissing ?? 'linkedin');
              setCanvasMode('live-browser');
              setMobileStudioSurface('live');
              setInterfaceMode('studio');
            }}
          />
        </main>
      ) : (
      <div
        className={
          'mx-auto flex w-full max-w-[1920px] flex-1 flex-col gap-3 px-3 pt-3 pb-4 md:px-6 lg:grid lg:min-h-0 lg:gap-5 lg:overflow-hidden lg:pt-5 lg:pb-5 ' +
          (showChat
            ? 'lg:grid-cols-[minmax(0,1.65fr)_minmax(20rem,1fr)]'
            : 'lg:grid-cols-1')
        }
      >
        {isStudioWorkspace && (
          <div
            role="tablist"
            aria-label="Mobile studio view"
            className="grid shrink-0 grid-cols-3 gap-1 rounded-2xl border border-[#e2e8f0] bg-white p-1 lg:hidden"
          >
            {(
              [
                { id: 'chat', label: 'Chat', icon: MessageSquare },
                { id: 'artboard', label: 'Artboard', icon: LayoutGrid },
                { id: 'live', label: 'Live', icon: Monitor },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const selectedTab = mobileStudioSurface === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selectedTab}
                  onClick={() => {
                    setMobileStudioSurface(item.id);
                    if (item.id === 'artboard') setCanvasMode('artboard');
                    if (item.id === 'live') setCanvasMode('live-browser');
                  }}
                  className={`inline-flex min-h-10 cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-semibold transition-colors ${
                    selectedTab
                      ? 'bg-[#0f172a] text-white'
                      : 'text-[#64748b] hover:bg-[#f1f5f9] hover:text-[#0f172a]'
                  }`}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  {item.label}
                </button>
              );
            })}
          </div>
        )}
        <main
          data-testid="automation-main-scroll"
          className={
            'min-w-0 space-y-5 lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain lg:pr-2 ' +
            (isStudioWorkspace && mobileVis.showChat ? 'max-lg:hidden' : '')
          }
        >
          <ConnectorOnboarding
            activeId={activeConnector?.id || null}
            onSelect={onConnectorSelect}
            requestedId={connectorRequest}
            onManageProfile={() =>
              navigateSubpage('/dashboard/profile/connections')
            }
            hideTrigger
            openSignal={connectorOpenSignal}
          />
          {pane === 'workspace' ? (
            <WorkspaceCanvasStage
              profileKey={activeChromeProfileKey}
              userId={workspaceSession?.user?.id}
              connectedPlatforms={workspaceSession?.connectedPlatforms ?? []}
              canvasMode={canvasMode}
              initialTab={liveBrowserTab}
              hideSurfaceTabsOnMobile={isStudioWorkspace}
              onCanvasModeChange={setCanvasMode}
              onConnectionsChanged={reloadWorkspaceSession}
            >
              <PipelineWorkspace
                pane={pane}
                workflowPlan={workflowPlan}
                templatePlans={templatePlans}
                selectedGrowthTemplateId={selectedGrowthTemplateId}
                growthState={workspaceGrowth}
                growthExecution={{
                  projection: workspaceExecution,
                  error: workspaceJournalError,
                }}
                workspaceOpen={workspaceOpen}
                savedWorkflows={savedWorkflows}
                beginNewWorkflow={beginNewWorkflow}
                selectSavedWorkflow={selectSavedWorkflow}
                closeWorkspace={closeWorkspace}
                connectorReady={connectorReady}
                activeConnector={activeConnector}
                applyGrowthTemplate={applyGrowthTemplate}
                chooseAction={chooseAction}
                platform={platform}
                action={action}
                events={events}
                active={active}
                busy={busy}
                planDirty={planDirty}
                formDirty={formDirty}
                planSaving={planSaving}
                activeWorkflow={activeWorkflow}
                configRequest={configRequest}
                setWorkflowPlan={setWorkflowPlan}
                setPlanDirty={setPlanDirty}
                applyTemplate={applyTemplate}
                saveWorkflowPlan={async () => {
                  await saveWorkflowPlan();
                }}
                cancelRun={cancelRun}
                runFormError={runFormError}
                annotateCapture={annotateCapture}
                form={form}
                setForm={setForm}
                selected={selected}
                scopeSection={scopeSection}
                setScopeSection={setScopeSection}
                pageOptions={pageOptions}
                selectedPage={selectedPage}
                profilePage={profilePage}
                setSelectedNode={setSelectedNode}
                platformLabel={platformLabel}
                available={available}
                loadingWorkflow={loadingWorkflow}
                launchRun={launchRun}
                resumeRun={resumeRun}
                pauseRun={pauseRun}
                setConnectorOpenSignal={setConnectorOpenSignal}
                PlatformIcon={PlatformIcon}
              />
            </WorkspaceCanvasStage>
          ) : null}
          {pane === 'history' && (
            <RunHistory
              runs={runs}
              onSelect={(run) => {
                selectRun(run);
                navigatePane('workspace');
              }}
            />
          )}
          {pane === 'growth' && (
            <CraftsLibrary
              selectedId={selectedCraftId}
              onSelected={navigateCraft}
              view={libraryView}
              onView={navigateCraftView}
              onBack={() => navigatePane('growth')}
              onChat={(text) => {
                if (text.startsWith('/craft')) {
                  void handleCraftCommand(text);
                } else chatNotice(text);
              }}
              revision={craftsRevision}
            />
          )}
          {(pane === 'profile' || pane === 'settings') && (
            <AccountHome
              pathname={pathname}
              pane={pane}
              available={available}
              selectedAccount={
                activeConnector
                  ? {
                      platform: activeConnector.platform,
                      label: activeConnector.label,
                      handle: activeConnector.handle,
                      profileUrl: activeConnector.profileUrl,
                      status: activeConnector.status,
                    }
                  : null
              }
              onNavigate={navigateSubpage}
              onSelectAccount={selectSocialAccount}
              linkedAccountId={activeConnector?.id}
              onConnect={() => {
                setConnectorRequest(null);
                setConnectorOpenSignal((value) => value + 1);
              }}
            />
          )}
          {pane === 'resumes' && (
            <CareerStudio
              mode={
                pathname === '/dashboard/resumes/profile'
                  ? 'profile'
                  : 'resumes'
              }
              onNavigate={navigateSubpage}
            />
          )}
          {(pane === 'memory' || pane === 'observer') && (
            <ActivityIntelligence
              initialView={pane}
              onNavigate={(path) => {
                navigate(path);
                setPane(
                  path.endsWith('/dashboard/observer') ? 'observer' : 'memory',
                );
              }}
            />
          )}
          {pane === 'research' && <LinkedInResearchStudio />}
          {pane === 'editorial' && <LinkedInEditorialStudio />}
        </main>
        <OperatorChatPanel
          pane={pane}
          selectedCraftSlug={selectedCraftSlug}
          inlineMobile={isStudioWorkspace}
          mobileChatOpen={isStudioWorkspace ? mobileVis.showChat : mobileChatOpen}
          showChat={showChat}
          onClose={() => {
            aiCall.end();
            voice.cancelPendingTranscript();
            setChatVisible(false);
            setMobileChatOpen(false);
          }}
          conversation={conversation}
          events={events}
          matorEvents={matorEvents}
          conversations={matorConversations}
          conversationMeta={conversationMeta}
          growthExecution={
            pane === 'workspace' && selectedGrowthTemplateId
              ? workspaceExecution
              : null
          }
          growthExecutionTitle={workspaceGrowth.program?.title}
          growthExecutionError={
            pane === 'workspace' && selectedGrowthTemplateId
              ? workspaceJournalError || workspaceGrowth.error
              : undefined
          }
          growthExecutionBusy={workspaceGrowth.working}
          onGrowthDecision={(runId, checkpointId, approved) =>
            submitWorkspaceCheckpoint(runId, checkpointId, 'decision', {
              approved,
            })
          }
          onGrowthInput={(runId, checkpointId, value) =>
            submitWorkspaceCheckpoint(runId, checkpointId, 'input', { value })
          }
          loading={matorLoading}
          modelId={settingsToggles.modelId ?? null}
          onModelChange={(modelId) => patchSettings({ modelId })}
          onSettingsSaved={syncSettingsFromComposer}
          onSwitchConversation={(id) => {
            aiCall.end();
            voice.cancelPendingTranscript();
            void switchConversation(id);
          }}
          onNewConversation={() => {
            aiCall.end();
            voice.cancelPendingTranscript();
            void newConversation();
          }}
          onRestorePipeline={() => void restoreMatorPipelineUi()}
          onSendText={(text, attachmentIds) => send(text, attachmentIds)}
          onUploadClarifyFile={uploadForClarify}
          attachmentPreviews={attachmentPreviews}
          onSaveMarkers={(attachmentId, markers, reviewId) => {
            return saveMarkers(attachmentId, markers, reviewId);
          }}
          reviews={reviews}
          platform={platform}
          normalizedHandle={normalizedHandle}
          selectedPage={selectedPage}
          annotateChatImageAvailable={Boolean(selectedPage && normalizedHandle)}
          onAnnotateDraft={annotateMatorDraft}
          onAnnotateAttachment={annotateMatorAttachment}
          currentRunId={currentRunId}
          onAnnotateCapture={annotateCapture}
          onEditReview={tagExistingReview}
          onInspectReview={inspectReview}
          reviewImage={reviewImage}
          imageError={imageError}
          message={message}
          onMessageChange={setMessage}
          onSendMessage={sendMessage}
          onPendingAssetsChange={(count) => {
            pendingAssetsRef.current = count > 0;
          }}
          checkpoint={checkpoint}
          voice={voice}
          call={aiCall}
          callReady={Boolean(activeWorkflow?.id && conversationMeta?.id)}
          operatorPendingLabel={operatorPendingLabel}
          onConfirmOperator={confirmPending}
          onConfirm={confirmChat}
          onReject={rejectChat}
          busy={matorPending}
          incomplete={Boolean(incomplete)}
          onIncompleteContinue={() => void incompleteContinue()}
          chatError={matorError}
        />
      </div>
      )}

      <CheckpointDialog
        checkpoint={checkpoint}
        checkpointError={checkpointError}
        inputReply={inputReply}
        onInputChange={setInputReply}
        onDecision={act}
        onCancel={cancelRun}
      />
      {imageDraft && (
        <VisualReviewPanel
          source={imageDraft}
          platform={platform}
          handle={normalizedHandle}
          pageUrl={selectedPage}
          nodeId="annotation"
          onClose={closeImageDraft}
          onSave={saveVisualReview}
        />
      )}
    </div>
  );
}
