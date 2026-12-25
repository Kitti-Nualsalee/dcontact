import {
  navigateWorkspaceRoute,
  parseWorkspaceRoute,
  useWorkspaceLocation,
} from './workspace-location.js';
import { WorkspaceShellSlot } from './shell/workspace-shell-slots.js';
import { createPortal } from 'react-dom';
import { WorkspaceChatCallSlot } from './shell/workspace-chat-call-slot.js';
import { ExternalPhoneControlPanel } from './external-phone-control-panel.js';
import { dialOutcomeKey, readDialOutcome, type DialOutcome } from './dial-outcome.js';
import { DeviceHubPanel } from './devices/device-hub-panel.js';
import type { MobileSetup } from './devices/mobile-setup.js';
import { deviceReadiness as readinessOf, type DeviceReadiness } from './devices/device-api.js';
import { preselectDevice, rememberDevice, rememberedDeviceId } from './devices/device-choice.js';
import { MobileSetupDialog } from './devices/mobile-setup-dialog.js';
import { useVoiceDevices } from './devices/use-voice-devices.js';
import { SoftphoneRow } from './devices/softphone-row.js';
import {
  readWorkingMarker,
  reclaimableLease,
  rememberOwnLease,
  resumableMarker,
  stampUnload,
  writeWorkingMarker,
  type WorkingMarker,
} from './working-marker.js';
import type { WorkspacePhoneControlMode } from './external-phone-control.js';
import {
  WORK_CUSTOMER_QUERY_ID,
  WorkCustomerPanel,
  type LinkedCustomer,
} from './work-customer-panel.js';
import { CasePanel, useCaseDrafts } from './case-panel.js';
import {
  ConsultNotice,
  TransferButton,
  TransferNotice,
  TransferPanel,
  useCallTransfer,
} from './call-transfer.js';
import { FlowData } from './flow-data.js';
import { RecordingBar, useRecordingControl } from './recording-control.js';
import type { AgentCallback } from './callbacks/callback-api.js';
import { CallbackList, useCallbackWhen } from './callbacks/callback-list.js';
import { CallbackSchedulePanel } from './callbacks/callback-schedule-panel.js';
import type { MyShift } from './shifts/shift-api.js';
import { MyShifts } from './shifts/my-shifts.js';
import { PreviewPanel } from './preview/preview-panel.js';
import { TimeOffPanel } from './shifts/time-off-panel.js';
import { MyAdherence } from './shifts/my-adherence.js';
import {
  callbackErrorKey,
  dueCount,
  governanceBlockKey,
  newlyDue,
  noticeKey,
} from './callbacks/callback-model.js';
import {
  WebchatCapacity,
  WebchatClosedPanel,
  WebchatClosedRows,
  WebchatOffers,
  previewOf,
  useVisitorName,
  WebchatRoomView,
  WebchatRows,
  WebchatWrapupPanel,
  useWebchat,
  type WebchatRoomTab,
} from './webchat/webchat-view.js';
import { useFloatingOverlapInset } from './floating-inset.js';
/**
 * Agent Workspace — D1.15 (#454): messages come from the `workspace`/`dphone` catalogs, CSS uses tokens only (`aw-*`),
 * inside AppShell (flag `ui.shell.v2`) it does not draw the old chrome and uses the floating dphone widget instead of the call control panel
 *
 * Rule that must not be broken (ADR-026): the dphone instance is created once per page load in `AgentWorkspace`;
 * collapsing/expanding/dragging/detaching the window and switching language only change the UI — no new SIP session, WebRTC or WS
 *
 * E1.12 (#486), #583: every tenant — the work point is the holder of the server-side work-session lease
 * (ADR-026 item 2): get the lease first, then connect the WS (with `leaseId`) and register SIP; losing the lease = stop taking new work immediately
 * and withdraw the SIP register when there is no work in hand — a call in progress/wrap-up is not cut (ADR-026 item 4)
 * flag off = exactly the old behavior (tab leader election decides)
 */
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { WrapupRuntime } from './wrapup-runtime.js';
import { useWrapupLimit, WrapupCountdown, WrapupTimeBadge } from './wrapup-countdown.js';
import {
  DispositionPicker,
  DispositionPlaceholder,
  useDispositionChoices,
} from './wrapup-dispositions.js';
import {
  choiceForSubmit,
  effectiveChoice,
  resultMatchesIntent,
  savedDispositionName,
} from './wrapup-choice.js';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Button,
  Dialog,
  Switch,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  toastQueue,
  useInShell,
  crossAppLinkProps,
} from '@d-contact/ui-react';
import {
  AgentApiError,
  type AgentWorkspaceApi,
  type AgentWorkspaceSnapshot,
  type AfterWork,
  type NotReadyReason,
  type WrapupResultV1,
  type WrapupIntentV1,
} from './agent-api.js';
import { EndedCallSnapshotReconciler } from './ended-call-snapshot.js';
import { createBrowserWorkspaceLeaderElection } from './leader-election.js';
import { BrowserDphone, type BrowserSipTransport, type DphoneState } from './dphone/dphone.js';
import type { SipJsTransportCallbacks } from './dphone/sip-js-transport.js';
import {
  createDphoneHost,
  phaseLabelKey,
  type DphoneCommand,
  type DphoneView,
} from './dphone/dphone-bridge.js';
import {
  DPHONE_SIZES,
  DphoneDetachedBar,
  DphoneWidget,
  type DphoneSize,
} from './dphone/dphone-widget.js';
import { useShellTokens } from './shell/tokens.js';
import { WorkspaceOutboundGate, type WorkspaceGovernanceAlert } from './workspace-governance.js';
import {
  WorkSessionClient,
  type WorkSessionApi,
  type WorkSessionState,
  type WorkSessionSurface,
} from './work-session.js';
import { workerTimers } from './background-timers/worker-timers.js';
import { WorkSessionPanel } from './work-session-panel.js';
import { PaneIcon, PaneSplitter, usePaneWidth, type PaneIconName } from './workspace-pane.js';
import { UtilityToolbar } from './utility-toolbar.js';
import { devicePreferences, micConstraint } from './device-preferences.js';
import { DeviceTestButton } from './device-test-panel.js';
import { IncomingPopup } from './incoming/incoming-popup.js';
import { readIncomingPopup, writeIncomingPopup } from './incoming/incoming-popup-preference.js';
import {
  StatusSummary,
  StatusGate,
  StatusSelector,
  SupervisorNotice,
  SystemNotice,
  focusStatusAfterNotice,
  fallbackReason,
  lastStatusChoice,
  rememberStatusChoice,
  type PrepFailure,
  type PrepStatus,
  type PrepStep,
  type StatusChoice,
} from './agent-status.js';
import './agent-workspace.css';
import './dphone/dphone.css';

/** V3: right panel tabs · main view · work list and the work selected in the list */
type InspectorTab = 'wrapup' | 'case' | 'callback' | 'details' | 'events' | 'readiness';
type MainTab = 'customer' | 'voice';
type ListTab = 'open' | 'closed' | 'callbacks' | 'preview' | 'shifts';
type MenuPage = 'callbacks' | 'preview' | 'shifts';

/** What the server does not store: NUL and half a surrogate pair */
const UNSTORABLE =
  /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

/** AM2.2 how long a page with nothing typed lets another page of the same Agent save first */
const UNTOUCHED_WAIT_MS = 5_000;

function isMenuPage(page: string | undefined): page is MenuPage {
  return page === 'callbacks' || page === 'preview' || page === 'shifts';
}
type Selection = 'current' | 'recent';
type MediaReadiness = 'UNCHECKED' | 'CHECKING' | 'READY' | 'BLOCKED';
type Availability = 'OFFLINE' | 'AVAILABLE';
type WorkspaceMessage =
  | 'snapshotLoadFailed'
  | 'offerConfirmFailed'
  | 'autoplayBlocked'
  | 'micEnded'
  | 'micBlocked'
  | 'registerFailed'
  | 'extensionCallFailed'
  | 'extensionAudioBlocked'
  | 'availabilityFailed'
  | 'availabilityPhoneCall'
  | 'wrapupFailed';

export interface WorkspaceAppProps {
  phoneControlMode?: WorkspacePhoneControlMode;
  sessionReady?: boolean;
  wrapupRuntime?: WrapupRuntime;
  identityKey?: string;
  recoveryRevision?: number;
  /** #1108 where a phone signs in; shown as a QR in the device-hub panel */
  mobileSetup?: MobileSetup;
  api?: AgentWorkspaceApi;
  tenantLabel?: string;
  onSignOut?: () => void;
  createDphone?: DphoneFactory;
  /** E1.12: REST for the work-session lease — absent = old behavior (no lease) */
  workSession?: WorkSessionApi;
  /** surface that asks for the lease (E1.9) — Workspace = `workspace` */
  workSessionSurface?: WorkSessionSurface;
  /**
   * E1.14: `embedded` = dphone embedded in a host — shows only dphone, audio devices, readiness and wrap-up
   * (no shell/detached window) using the same call-work logic as Workspace
   */
  variant?: 'workspace' | 'embedded';
  /** E1.14: call-work events, for the embed runtime to send screen-pop/activity to the host */
  onCallEvent?: (event: WorkspaceCallEvent) => void;
  /** E1.14: lease currently held (undefined = not held) — used to attach `x-work-session-lease-id` */
  onLeaseChange?: (leaseId: string | undefined) => void;
  /** #588: there is an incoming call, a call in hand or an unsaved wrap-up — the shell uses it to confirm before sign-out */
  onWorkInHandChange?: (active: boolean) => void;
  /** #1359: a new value asks for the work to be read now, e.g. right after the host's number was dialled */
  rereadSignal?: number;
  /** #1158 the view is hidden under the supervisor view; a ringing call calls `onRingingWhileHidden` */
  hidden?: boolean;
  onRingingWhileHidden?: () => void;
}

export type WorkspaceCallInteraction = NonNullable<AgentWorkspaceSnapshot['interaction']>;
export type WorkspaceCallEvent =
  | { type: 'offered' | 'answered'; interaction: WorkspaceCallInteraction }
  // #1359: a call the Agent dialled ended; `superseded` = the Agent already has the next call
  // `dial.over` comes at once, `dial.ended` when the server said why
  | { type: 'dial.over'; interaction: WorkspaceCallInteraction }
  | {
      type: 'dial.ended';
      interaction: WorkspaceCallInteraction;
      outcome: DialOutcome;
      superseded?: boolean;
    }
  | { type: 'wrapup.completed'; interaction: WorkspaceCallInteraction; disposition: string };

export type DphoneFactory = (
  remoteAudio: HTMLAudioElement,
  callbacks: SipJsTransportCallbacks,
) => BrowserDphone;

export function createDeterministicDphone(callbacks: SipJsTransportCallbacks = {}): BrowserDphone {
  let session: string | undefined;
  const transport: BrowserSipTransport = {
    configure: async () => undefined,
    register: async () => {
      window.setTimeout(() => callbacks.onInvitation?.(), 0);
    },
    unregister: async () => undefined,
    accept: async () => {
      session = crypto.randomUUID();
      window.setTimeout(() => callbacks.onSessionEstablished?.(), 0);
    },
    reject: async () => undefined,
    hold: async () => undefined,
    resume: async () => undefined,
    sendDtmf: async () => undefined,
    hangup: async () => {
      session = undefined;
      callbacks.onSessionTerminated?.();
    },
    setMuted: () => undefined,
    sessionId: () => session,
  };
  return new BrowserDphone(transport);
}

/**
 * Evidence for acceptance (dev/e2e only): the SIP session and WS connection in use.
 * Playwright reads it before/after collapse-expand-detach-language switch and must get the same value
 */
interface DphoneDiagnostics {
  sipSessionId(): string | undefined;
  wsConnectionId(): string | undefined;
  /** E1.12: work-session lease currently held (if any) */
  workSessionLeaseId(): string | undefined;
}

declare global {
  interface Window {
    __dcontactDphone?: DphoneDiagnostics;
  }
}

const SIZE_KEY = 'dcontact.dphone.size';
/** #1158 U3: how long the start page waits for an attached D-Phone to register (20 × 1 s) */
const DEVICE_READY_ATTEMPTS = 20;
const DEVICE_READY_POLL_MS = 1_000;
/** how long the second unanswered heartbeat may take before the socket counts as dead */
const LIVE_SILENCE_MS = 5_000;
/** how long the server may take to bind a new socket to the lease */
const LIVE_HANDSHAKE_MS = 10_000;
/** waits between tries to open a lost session socket again: the last one repeats, well within the lease's 60 seconds */
const LIVE_RECONNECT_MS = [1_000, 2_000, 5_000, 10_000];
/** how often a lease is offered back after the Agent's phone is gone */
const PHONE_LOST_RELEASE_MS = 5_000;
const DTMF_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

function formatDuration(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function loadSize(): DphoneSize {
  try {
    const saved = localStorage.getItem(SIZE_KEY);
    if (saved && (DPHONE_SIZES as readonly string[]).includes(saved)) return saved as DphoneSize;
  } catch {
    // size is a convenience, not important data
  }
  return 'compact';
}

/** the token comes before the content, then `AgentWorkspace` is mounted once (dphone must not be created again) */
export function WorkspaceApp(props: WorkspaceAppProps) {
  const tokensReady = useShellTokens();
  if (!tokensReady) return null;
  return <AgentWorkspace {...props} />;
}

function AgentWorkspace({
  phoneControlMode = 'browser',
  sessionReady = true,
  wrapupRuntime,
  identityKey = 'standalone-document',
  recoveryRevision,
  api,
  tenantLabel = 'acme.d-contact.io',
  onSignOut,
  createDphone,
  workSession,
  workSessionSurface = 'workspace',
  variant = 'workspace',
  onCallEvent,
  onLeaseChange,
  onWorkInHandChange,
  rereadSignal,
  mobileSetup,
  hidden = false,
  onRingingWhileHidden,
}: WorkspaceAppProps) {
  const embedded = variant === 'embedded';
  const keepLeaseOnExit = useRef(false);
  const extensionControl = !embedded && phoneControlMode === 'chrome-extension';
  // #1100 the D-Phone app holds the audio: the Workspace never registers SIP, like the control simulator
  // #1340 C1: the dphone embed in a CRM uses the attached D-Phone the same way when the tenant has Device Hub on
  const deviceHubControl = phoneControlMode === 'device-hub';
  // #1158 U3: the v3 shell's start page lists the Agent's D-Phone devices (owner decision 5, ADR-041)
  const shellV3 = useContext(WorkspaceShellSlot).v3;
  keepLeaseOnExit.current = embedded && deviceHubControl;
  const gateDevicesMode = deviceHubControl && shellV3;
  const externalControl =
    (!embedded && phoneControlMode === 'external-simulator') || deviceHubControl;
  const { t, i18n } = useTranslation('workspace');
  const { t: td } = useTranslation('dphone');
  const visitorName = useVisitorName();
  const { locale } = useLocale();
  // embedded has no shell but uses the new shell's widget (D1.15) just the same
  const inShellFrame = useInShell();
  const inShell = inShellFrame || variant === 'embedded';
  const leaderElection = useMemo(
    () => createBrowserWorkspaceLeaderElection(crypto.randomUUID()),
    [],
  );
  const [workingTab, setWorkingTab] = useState<boolean>();
  const [mediaReadiness, setMediaReadiness] = useState<MediaReadiness>('UNCHECKED');
  const [availability, setAvailability] = useState<Availability>('OFFLINE');
  const [availabilityPending, setAvailabilityPending] = useState(false);
  // #1106 read by the device-hub snapshot follow-up, which runs outside render
  const availabilityRef = useRef<Availability>('OFFLINE');
  availabilityRef.current = availability;
  const availabilityPendingRef = useRef(false);
  availabilityPendingRef.current = availabilityPending;
  const availableSinceRef = useRef(0);
  const deviceFollowChain = useRef(0);
  useEffect(() => {
    if (availability === 'AVAILABLE') availableSinceRef.current = Date.now();
  }, [availability]);
  const [availabilityError, setAvailabilityError] = useState<WorkspaceMessage>();
  const availabilityGeneration = useRef(0);
  const mediaReadinessRef = useRef(mediaReadiness);
  mediaReadinessRef.current = mediaReadiness;
  // messages are stored as keys and translated at render — they follow a language switch
  const [mediaError, setMediaError] = useState<WorkspaceMessage>();
  const [snapshot, setSnapshot] = useState<AgentWorkspaceSnapshot>();
  const snapshotRef = useRef<AgentWorkspaceSnapshot | undefined>(undefined);
  snapshotRef.current = snapshot;
  // #938 status picker page after login and the status selector (enabled when the server supports agentStatusV1 from #937)
  const [reasons, setReasons] = useState<NotReadyReason[]>([]);
  // #1329 the tenant lets an Agent go Not Ready without a reason
  const [reasonOptional, setReasonOptional] = useState(false);
  const [gate, setGate] = useState<'pending' | 'open' | 'done'>('pending');
  const [gateInitial] = useState<StatusChoice>(lastStatusChoice);
  // #1158 U3: a reload while taking work starts again with the same status instead of the start page
  const [resuming, setResuming] = useState<WorkingMarker>();
  const resumeStarted = useRef(false);
  const resumeAcquired = useRef(false);
  const [endingWork, setEndingWork] = useState(false);
  // #1158 U3: after "End work" this page does not take the lease back by itself (only "Start" does)
  const [workEnded, setWorkEnded] = useState(false);
  // #1340 an embed that reloaded and holds a remembered lease takes it back by itself: until then (briefly) say so
  // instead of offering a "start here" that would only be replaced a moment later
  const [resumeGrace, setResumeGrace] = useState(() =>
    Boolean(embedded && workSession?.resumableLeaseId?.()),
  );
  useEffect(() => {
    if (!resumeGrace) return;
    const timer = window.setTimeout(() => setResumeGrace(false), 15_000);
    return () => window.clearTimeout(timer);
  }, [resumeGrace]);
  const [focusStart, setFocusStart] = useState(0);
  const [prep, setPrep] = useState<{
    preparing: boolean;
    steps: Partial<Record<PrepStep, PrepStatus>>;
    failure?: PrepFailure;
  }>({ preparing: false, steps: {} });
  const [statusPending, setStatusPending] = useState(false);
  const [statusError, setStatusError] = useState<PrepFailure | 'change' | 'chatBusy' | 'endWork'>();
  const [acknowledgedChange, setAcknowledgedChange] = useState<string | null>();
  const [snapshotError, setSnapshotError] = useState<WorkspaceMessage>();
  const [dphoneState, setDphoneState] = useState<DphoneState>({ phase: 'OFFLINE' });
  const [dphoneError, setDphoneError] = useState<WorkspaceMessage>();
  const [muted, setMuted] = useState(false);
  const fallbackRuntime = useMemo(() => {
    const runtime = new WrapupRuntime();
    runtime.setOwner(identityKey);
    return runtime;
  }, [identityKey]);
  const runtime = wrapupRuntime ?? fallbackRuntime;
  useSyncExternalStore(runtime.subscribe, runtime.version);
  const draft = runtime.select(identityKey, snapshot?.interaction);
  const wrapupState = draft.read();
  const wrapupDisposition = wrapupState.disposition;
  const wrapupPending = wrapupState.pending;
  const wrapupError = wrapupState.error;
  const wrapupNote = wrapupState.note;
  const wrapupUnknown = wrapupState.unknown;
  const completed = wrapupState.result ? wrapupState : runtime.latestCompleted(identityKey);
  const savedWrapup = completed?.result;
  const wrapupAlreadyCompleted = completed?.alreadyCompleted;
  const wrapupDispositionId = wrapupState.dispositionId;
  const setWrapupDisposition = (disposition?: string) => draft.update({ disposition });
  const setWrapupDispositionId = (dispositionId?: string) => draft.update({ dispositionId });
  const setWrapupPending = (pending: boolean) => draft.update({ pending });
  const setWrapupError = (error?: 'wrapupFailed' | 'dispositionNotOffered') =>
    draft.update({ error });
  const setWrapupNote = (note: string) => draft.update({ note });
  const setWrapupUnknown = (unknown: boolean) => draft.update({ unknown });
  const setSavedWrapup = (result: WrapupResultV1) => draft.update({ result });
  const setWrapupAlreadyCompleted = (alreadyCompleted: boolean) =>
    draft.update({ alreadyCompleted });
  const wrapupTarget = wrapupState.interaction ?? snapshot?.interaction;
  // AM3 the choices of the work's queue; absent (flag off) or failing means the two fixed outcomes
  const choiceLoader =
    wrapupTarget?.state === 'WRAPUP' &&
    wrapupTarget.voiceWrapupPolicy === 'VOICE_NOTE_V1' &&
    snapshot?.capabilities?.voiceWrapupV1 === 1
      ? api?.dispositionChoices
      : undefined;
  const { state: choicesState, reload: reloadChoices } = useDispositionChoices(
    choiceLoader,
    wrapupTarget?.id,
  );
  const wrapupFormRef = useRef<HTMLElement>(null);
  const savedTitleRef = useRef<HTMLHeadingElement>(null);
  const refocusSaved = useRef(false);
  const savedId = savedWrapup?.interactionId;
  useEffect(() => {
    // the form went away under the Agent when the time was up: continue on what was saved
    if (!savedId || !refocusSaved.current) return;
    refocusSaved.current = false;
    savedTitleRef.current?.focus();
  }, [savedId]);
  const dispositionFirst = useRef<HTMLButtonElement & HTMLInputElement>(null);
  const refocusDisposition = useRef(false);
  useEffect(() => {
    // after a refused choice the reloaded list takes focus, so the Agent is not left on <body>
    if (choicesState.status === 'ready' && refocusDisposition.current) {
      refocusDisposition.current = false;
      dispositionFirst.current?.focus();
    }
  }, [choicesState.status]);
  // AM2.2 the queue's note template, put in once and only into a note the Agent has not started
  const noteTemplate =
    choicesState.status === 'ready' ? choicesState.choices.noteTemplate : undefined;
  const templateTarget = wrapupTarget?.id;
  useEffect(() => {
    const current = draft.read();
    if (noteTemplate && templateTarget && current.template === undefined && !current.result)
      draft.update({
        template: noteTemplate,
        ...(current.note || current.intent ? {} : { note: noteTemplate }),
      });
    // `draft` is a new object on every render and always the one of `templateTarget`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteTemplate, templateTarget]);
  const [reconciledRevision, setReconciledRevision] = useState<number>();
  const [copiedNote, setCopiedNote] = useState<string>();
  const [networkRevision, setNetworkRevision] = useState(0);
  const acceptingSession =
    sessionReady && (recoveryRevision === undefined || reconciledRevision === recoveryRevision);
  const [governanceAlert, setGovernanceAlert] = useState<WorkspaceGovernanceAlert>();
  const [liveRetry, setLiveRetry] = useState(0);
  const [dphoneSize, setDphoneSize] = useState<DphoneSize>(loadSize);
  const [detached, setDetached] = useState(false);
  // V3: the right panel picks the tab that needs doing next when the work state changes (the user can still switch it)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('readiness');
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [mainTab, setMainTab] = useState<MainTab>('customer');
  // #956 case draft per work, and the customer linked to the current work (reported from WorkCustomerPanel)
  const caseDrafts = useCaseDrafts();
  const [workCustomer, setWorkCustomer] = useState<{
    workId: string;
    customer: LinkedCustomer | null | undefined;
  }>();
  const [caseFocus, setCaseFocus] = useState(0);
  const inspectorRef = useRef<HTMLElement>(null);
  useFloatingOverlapInset(inspectorRef, inspectorOpen);
  const [chosenListTab, setChosenListTab] = useState<ListTab>('open');
  // #1158 U2 (v3): callbacks, preview dialling and shifts are pages of the menu (`#/work/<page>`), not tabs
  const shellSlots = useContext(WorkspaceShellSlot);
  const v3 = shellSlots.v3;
  const workRoute = parseWorkspaceRoute(new URL(useWorkspaceLocation()));
  const routePage =
    v3 && workRoute.view === 'agent' && isMenuPage(workRoute.page) ? workRoute.page : undefined;
  const listTab: ListTab = v3
    ? (routePage ?? (chosenListTab === 'closed' ? 'closed' : 'open'))
    : chosenListTab;
  const setListTab = (tab: ListTab) => {
    if (v3 && isMenuPage(tab)) {
      navigateWorkspaceRoute({ view: 'agent', page: tab });
      return;
    }
    if (v3) {
      const here = parseWorkspaceRoute(new URL(window.location.href));
      if (here.view === 'agent' && isMenuPage(here.page)) navigateWorkspaceRoute({ view: 'agent' });
    }
    setChosenListTab(tab);
  };
  // the list follows new work by itself, but a menu page the user opened (or reloaded on) stays:
  // only work that arrives after the first one this page saw takes the Agent back to the list
  const seenWork = useRef<string | undefined>(undefined);
  const showListFor = (workId: string | undefined) => {
    setChosenListTab('open');
    if (!v3 || !workId) return;
    const first = seenWork.current === undefined;
    const arrived = !first && seenWork.current !== workId;
    seenWork.current = workId;
    if (!arrived) return;
    const here = parseWorkspaceRoute(new URL(window.location.href));
    if (here.view === 'agent' && isMenuPage(here.page)) navigateWorkspaceRoute({ view: 'agent' });
  };
  const [selection, setSelection] = useState<Selection>('current');
  const listWidth = usePaneWidth('dcontact.workspace.listWidth', 260, 200, 360);
  const inspectorWidth = usePaneWidth('dcontact.workspace.inspectorWidth', 340, 280, 480);
  const [now, setNow] = useState(() => Date.now());
  const mediaStream = useRef<MediaStream | undefined>(undefined);
  const remoteAudio = useRef<HTMLAudioElement | null>(null);
  const dphone = useRef<BrowserDphone | undefined>(undefined);
  const endedCallSnapshot = useRef<EndedCallSnapshotReconciler | undefined>(undefined);
  const liveConnectionId = useRef<string | undefined>(undefined);
  const popup = useRef<Window | null>(null);
  // id of the detached window this tab opened — the host accepts hello/bye/commands only from this id
  const remoteId = useRef<string | undefined>(undefined);
  const governanceGate = useMemo(() => new WorkspaceOutboundGate(), []);
  // E1.12: work-session lease — `disabled` = `workSession` was not passed in (test/harness only)
  // #583: every tenant enforces the lease now, so there is no "tenant does not enforce" state from the server
  const leaseClient = useRef<WorkSessionClient | undefined>(undefined);
  const [lease, setLease] = useState<WorkSessionState | { phase: 'disabled' }>(
    workSession ? { phase: 'idle' } : { phase: 'disabled' },
  );
  const [socketLeaseId, setSocketLeaseId] = useState<string>();
  const [deviceRevision, setDeviceRevision] = useState(0);
  const [deviceReadiness, setDeviceReadiness] = useState<DeviceReadiness>('NONE');
  const deviceReadinessRef = useRef<DeviceReadiness>('NONE');
  deviceReadinessRef.current = deviceReadiness;
  const [disconnectedPhoneLease, setDisconnectedPhoneLease] = useState<string>();
  const [customerInvalidation, setCustomerInvalidation] = useState(0);
  const customerLease = useRef<string | undefined>(undefined);
  const enforced = lease.phase !== 'disabled';
  const leaseHeld = lease.phase === 'held';
  /** #1359 the server has not been heard for so long that it sends no new work here, though it may take the lease back */
  const [leaseAway, setLeaseAway] = useState(false);
  // #1340 a lapsed holder with only wrap-ups left is movable: show the move panel even though the wrap-ups count as work in hand
  const lapsedWrapupsHolder =
    (lease.phase === 'standby' || lease.phase === 'takingOver') &&
    lease.holder?.takeoverable === true;
  const lapsedWrapupCount = lapsedWrapupsHolder ? (lease.holder?.wrapupCount ?? 1) : 0;
  // wrap-ups moved here with the work: told after the move, until the form is gone
  const [movedWrapups, setMovedWrapups] = useState(0);
  useEffect(() => {
    // after moving work here the wrap-ups are in this tab: land on them (or the page title) instead of <body>
    if (movedWrapups === 0 || lease.phase !== 'held') return;
    const frame = requestAnimationFrame(() => {
      const target =
        document.getElementById('wrapup-title') ?? document.querySelector<HTMLElement>('h1');
      if (target) {
        target.tabIndex = -1;
        target.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [movedWrapups, lease.phase]);
  useEffect(() => {
    if (movedWrapups > 0 && lease.phase === 'held' && wrapupTarget?.state !== 'WRAPUP') {
      setMovedWrapups(0);
    }
  }, [movedWrapups, lease.phase, wrapupTarget?.state]);
  // #1044 web chat: the Agent's rooms live in their own store; this page only decides what is in view
  const webchatEnabled = !embedded && snapshot?.capabilities?.webchatV1 === 1;
  const webchat = useWebchat({
    api: api?.webchat,
    enabled: webchatEnabled,
    submitWrapup: api?.submitWrapupV1,
    loadDispositions: api?.dispositionChoices,
  });
  const webchatRef = useRef(webchat);
  webchatRef.current = webchat;
  const chatState = webchat?.state;
  const chatRoom = chatState?.rooms.find(
    (room) => room.chat.interactionId === chatState.selectedId,
  );
  const chatClosed = chatRoom
    ? undefined
    : chatState?.closed.find((closed) => closed.interactionId === chatState.selectedId);
  const chatInView = Boolean(chatRoom || chatClosed);
  const chatRooms = chatState?.rooms.length ?? 0;
  const chatOffers = chatState?.offers.length ?? 0;
  // #1061 agent-scheduled callbacks: the list is read again every 20 seconds and after each command
  const callbacksApi =
    !embedded && snapshot?.capabilities?.agentCallbacksV1 === 1 ? api?.callbacks : undefined;
  const [callbacks, setCallbacks] = useState<{
    status: 'loading' | 'ready' | 'failed';
    items: AgentCallback[];
  }>({ status: 'loading', items: [] });
  const [callbackBusy, setCallbackBusy] = useState<string | null>(null);
  const callbackNoticed = useRef(new Set<string>());
  // set when the Agent dials a callback: the D-Phone call that rings next is that callback and is answered for them
  const callbackAutoAnswerUntil = useRef(0);
  const [autoAnswering, setAutoAnswering] = useState(false);
  const [incomingPopup, setIncomingPopup] = useState(() => readIncomingPopup(() => localStorage));
  const [deviceAccept, setDeviceAccept] = useState<{
    interactionId: string;
    phase: 'pending' | 'applied' | 'failed';
  }>();
  // #1086 preview campaigns of the Agent's team: the panel reads its own data while the tab is open
  const previewApi =
    !embedded && snapshot?.capabilities?.outboundPreviewV1 === 1 ? api?.preview : undefined;
  // #1073 the Agent's own published shifts: read when the tab opens and every 10 minutes while it stays open
  const shiftsApi =
    !embedded && snapshot?.capabilities?.wfmMyShiftsV1 === 1 ? api?.shifts : undefined;
  const [shifts, setShifts] = useState<{
    status: 'loading' | 'ready' | 'failed';
    items: MyShift[];
  }>({ status: 'loading', items: [] });
  const refreshShifts = useCallback(async () => {
    if (!shiftsApi) return;
    try {
      const list = await shiftsApi.myShifts();
      setShifts({ status: 'ready', items: list.items });
    } catch {
      setShifts((current) => ({ ...current, status: 'failed' }));
    }
  }, [shiftsApi]);
  const shiftsOpen = Boolean(shiftsApi) && listTab === 'shifts';
  useEffect(() => {
    if (!shiftsOpen) return;
    void refreshShifts();
    const timer = window.setInterval(() => void refreshShifts(), 10 * 60_000);
    return () => window.clearInterval(timer);
  }, [shiftsOpen, refreshShifts]);
  const refreshCallbacks = useCallback(async () => {
    if (!callbacksApi) return;
    try {
      const list = await callbacksApi.list();
      setCallbacks({ status: 'ready', items: list.items });
    } catch {
      setCallbacks((current) => ({ ...current, status: 'failed' }));
    }
  }, [callbacksApi]);
  useEffect(() => {
    if (!callbacksApi) return;
    void refreshCallbacks();
    const timer = window.setInterval(() => void refreshCallbacks(), 20_000);
    return () => window.clearInterval(timer);
  }, [callbacksApi, refreshCallbacks]);
  const callbackWhen = useCallbackWhen(locale);
  const callbacksDue = dueCount(callbacks.items, now);
  // a one-time notice when a callback's time comes (again after it was moved)
  useEffect(() => {
    const fresh = newlyDue(callbacks.items, now, callbackNoticed.current);
    if (fresh.length === 0) return;
    for (const item of fresh) callbackNoticed.current.add(noticeKey(item));
    const first = fresh[0]!;
    toastQueue.add(
      {
        title:
          fresh.length === 1
            ? t('callback.dueToast', {
                name: first.customerVisible
                  ? (first.contactName ?? first.number ?? '')
                  : t('callback.customerHidden'),
              })
            : t('callback.dueToastMany', { count: fresh.length }),
        tone: 'attention',
      },
      { timeout: 10000 },
    );
  }, [callbacks.items, now, t]);
  // a system state (offered, busy, wrapping up) reads as chat work when it comes from chats, not a call
  const agentStateLabel = (state: NonNullable<AgentWorkspaceSnapshot['agent']>['state']) =>
    chatRooms + chatOffers > 0 &&
    !snapshot?.interaction &&
    (state === 'RESERVED' || state === 'BUSY' || state === 'ACW')
      ? t(`chat.agentState.${state}`)
      : state === 'BREAK' && snapshot?.agent.systemReason
        ? t(`agentStatus.system.${snapshot.agent.systemReason}.state`)
        : t(`agentState.${state}`);
  const [chatTab, setChatTab] = useState<WebchatRoomTab>('conversation');
  const [chatFocus, setChatFocus] = useState(0);
  const [chatWrapupFocus, setChatWrapupFocus] = useState(0);
  const inCall =
    dphoneState.phase === 'CONNECTING' ||
    dphoneState.phase === 'ACTIVE' ||
    dphoneState.phase === 'HELD' ||
    ((dphoneState.phase === 'RECONNECTING' || dphoneState.phase === 'RECOVERY_REQUIRED') &&
      Boolean(dphoneState.interactionId));
  // work in hand = a call or an interaction that still needs work (ACTIVE/WRAPUP) — the server does not release the lease meanwhile
  const workInHand =
    inCall ||
    wrapupPending ||
    wrapupUnknown ||
    snapshot?.interaction?.state === 'ACTIVE' ||
    snapshot?.interaction?.state === 'WRAPUP' ||
    // #1267 talking to a colleague who has a customer waiting
    (snapshot?.consult !== undefined && snapshot.consult.status !== 'RINGING') ||
    // #1044 a chat in hand (talking or waiting for its result) is work the server keeps the lease for
    chatRooms > 0;
  // #1158 U3: on the v3 shell the start page also picks the D-Phone device in device-hub mode
  const statusV1 =
    snapshot?.capabilities?.agentStatusV1 === 1 &&
    inShellFrame &&
    (!externalControl || gateDevicesMode) &&
    !extensionControl &&
    Boolean(api?.setAgentState);
  useEffect(() => {
    if (!statusV1 || !api?.notReadyReasons) return;
    let cancelled = false;
    void api
      .notReadyReasons()
      .then((list) => {
        if (cancelled) return;
        setReasons(list.reasons);
        setReasonOptional(!list.reasonRequired);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [statusV1, api]);
  // while idle, read the snapshot periodically so the state a Supervisor changed and the time in state match the server
  useEffect(() => {
    if (!statusV1 || gate !== 'done' || workInHand || !api) return;
    const timer = window.setInterval(() => {
      void api
        .snapshot()
        .then(setSnapshot)
        .catch(() => undefined);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [statusV1, gate, workInHand, api]);
  // work in hand when the page opens (including reload during a call) = skip the status picker — UI principle 4
  // #1044 chats in hand count as work too, so wait until they are known
  const chatsKnown = !webchatEnabled || !api?.webchat || chatState?.ready === true;
  useEffect(() => {
    if (!statusV1 || gate !== 'pending' || !chatsKnown) return;
    const agentId = snapshot?.agent.id;
    const marker =
      shellV3 && !workInHand && agentId
        ? resumableMarker(readWorkingMarker(), agentId, Date.now())
        : undefined;
    // a marker that does not resume this load (duplicated tab, another sign-in, old) is dropped
    if (shellV3 && !marker) writeWorkingMarker(undefined);
    if (marker) setResuming(marker);
    setGate(workInHand || marker ? 'done' : 'open');
  }, [statusV1, gate, workInHand, chatsKnown, shellV3, snapshot?.agent.id]);
  // #1158 U3: the page going away (reload) stamps the marker, so only the next load of this tab resumes
  useEffect(() => {
    if (!shellV3) return;
    const onPageHide = () => stampUnload(Date.now());
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [shellV3]);
  // #1158 U3: a Supervisor or the system changed the state: a reload follows that, not the old choice
  // Only a change that arrives while working counts: the snapshot still shows the OFFLINE the system set when
  // the last lease was released (stale until the next refresh), and that must not clear the marker just written.
  const agentChange = snapshot?.agent;
  const seenStateSince = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!agentChange) return;
    const previous = seenStateSince.current;
    seenStateSince.current = agentChange.stateSince ?? null;
    if (!shellV3 || gate !== 'done' || resuming) return;
    if (previous === undefined || previous === seenStateSince.current) return;
    if (agentChange.changedBy !== 'SUPERVISOR' && agentChange.changedBy !== 'SYSTEM') return;
    const marker = readWorkingMarker();
    if (!marker) return;
    if (agentChange.state === 'AVAILABLE')
      writeWorkingMarker({ ...marker, choice: { state: 'AVAILABLE' } });
    else if (agentChange.state === 'BREAK' && agentChange.reasonCode)
      writeWorkingMarker({
        ...marker,
        choice: { state: 'BREAK', reasonCode: agentChange.reasonCode },
      });
    else if (agentChange.state === 'OFFLINE' || agentChange.state === 'BREAK')
      writeWorkingMarker(undefined);
  }, [
    shellV3,
    gate,
    resuming,
    agentChange,
    agentChange?.state,
    agentChange?.reasonCode,
    agentChange?.changedBy,
    agentChange?.stateSince,
  ]);
  // can take new work: flag on = holds the lease; flag off = working tab (old)
  const ownsWork =
    acceptingSession && !wrapupPending && !wrapupUnknown && (enforced ? leaseHeld : workingTab);
  // keep SIP/WS/dphone window: flag on = holds the lease or still has work in hand; flag off = working tab (old)
  const mediaOwner = enforced ? leaseHeld || workInHand : workingTab;
  // #588: signing out now would cut a call, miss an offered or ringing call, or drop an unsaved wrap-up
  // (an offer is also counted from the snapshot — a tab that does not hold media, or whose INVITE has not arrived, has no RINGING)
  const signOutLosesWork =
    workInHand ||
    dphoneState.phase === 'RINGING' ||
    snapshot?.interaction?.state === 'ASSIGNED' ||
    snapshot?.consult !== undefined ||
    chatOffers > 0;
  const onWorkInHandChangeRef = useRef(onWorkInHandChange);
  onWorkInHandChangeRef.current = onWorkInHandChange;
  useEffect(() => {
    onWorkInHandChangeRef.current?.(signOutLosesWork);
  }, [signOutLosesWork]);
  // after unmount this page has no work in hand — do not leave the shell stuck in the "has work" state
  useEffect(() => () => onWorkInHandChangeRef.current?.(false), []);
  const onCallEventRef = useRef(onCallEvent);
  onCallEventRef.current = onCallEvent;
  // offered/answered once per interaction+state (the snapshot can be loaded many times)
  const announced = useRef<string | undefined>(undefined);
  const interactionKey = snapshot?.interaction
    ? `${snapshot.interaction.id}:${snapshot.interaction.state}`
    : undefined;
  useEffect(() => {
    const interaction = snapshot?.interaction;
    if (!interaction || !interactionKey || announced.current === interactionKey) return;
    announced.current = interactionKey;
    if (interaction.state === 'ASSIGNED')
      onCallEventRef.current?.({ type: 'offered', interaction });
    if (interaction.state === 'ACTIVE') onCallEventRef.current?.({ type: 'answered', interaction });
  }, [interactionKey, snapshot]);
  // V3: entered WRAPUP/outcome saved → summary (open the panel), audio device not ready (e.g. reload during a call)
  // or controlling the call with an external softphone or no work → readiness, otherwise → details + Customer 360
  // the user can still switch tabs or close the panel
  const readinessFirst = externalControl || mediaReadiness !== 'READY';
  const wrapupFormOpen =
    wrapupTarget?.state === 'WRAPUP' && savedWrapup?.interactionId !== wrapupTarget.id;
  const detailFocus = wrapupFormOpen
    ? `wrapup:${wrapupTarget.id}`
    : savedWrapup && savedWrapup.interactionId === wrapupTarget?.id
      ? `wrapup:saved:${savedWrapup.interactionId}`
      : snapshot?.interaction && !readinessFirst
        ? `details:${snapshot.interaction.id}`
        : snapshot
          ? 'readiness'
          : undefined;
  useEffect(() => {
    if (!detailFocus) return;
    const tab = detailFocus.split(':')[0] as InspectorTab;
    setInspectorTab(tab);
    setSelection('current');
    showListFor(tab === 'readiness' ? undefined : detailFocus.split(':').pop());
    if (tab === 'wrapup' || tab === 'readiness') setInspectorOpen(true);
    if (tab === 'details') setMainTab('customer');
  }, [detailFocus]);
  // #1359: how a call the Agent dialled ended: a customer who was never connected is said out loud, and a finished
  // call moves the keyboard to its wrap-up
  const dialled = useRef<WorkspaceCallInteraction | undefined>(undefined);
  const [unanswered, setUnanswered] = useState<{
    interaction: WorkspaceCallInteraction;
    outcome: DialOutcome;
  }>();
  /** the newest call in hand: a late answer about an earlier dial is not shown over it */
  const lastCall = useRef<string | undefined>(undefined);
  const [dialEndedConnected, setDialEndedConnected] = useState<string>();
  useEffect(() => {
    if (!snapshot) return;
    const interaction = snapshot.interaction;
    const live =
      interaction?.state === 'ASSIGNED' || interaction?.state === 'ACTIVE'
        ? interaction
        : undefined;
    const ended = dialled.current;
    if (live) {
      dialled.current = live.clickToCall ? live : undefined;
      lastCall.current = live.id;
      setUnanswered(undefined);
      if (ended?.id === live.id) return;
    } else dialled.current = undefined;
    // the router may give the next call before this page sees that the dial is over
    if (!ended) return;
    const after = interaction?.id === ended.id ? interaction : undefined;
    if (ended.state === 'ASSIGNED' && !after?.answeredAt) {
      // said at once, and only the words change when the reason is known: nothing moves under the Agent's hands
      if (!live) {
        setUnanswered({ interaction: ended, outcome: 'not_connected' });
        onCallEventRef.current?.({ type: 'dial.over', interaction: ended });
      }
      void readDialOutcome(api, ended.id).then((outcome) => {
        const superseded = lastCall.current !== ended.id;
        setUnanswered((shown) =>
          shown?.interaction.id === ended.id ? { interaction: ended, outcome } : shown,
        );
        onCallEventRef.current?.({ type: 'dial.ended', interaction: ended, outcome, superseded });
      });
    } else {
      if (!live) setDialEndedConnected(ended.id);
      onCallEventRef.current?.({
        type: 'dial.ended',
        interaction: after ?? ended,
        outcome: 'connected',
      });
    }
  }, [snapshot, api]);
  useEffect(() => {
    if (dialEndedConnected) document.getElementById('wrapup-title')?.focus();
  }, [dialEndedConnected]);
  useEffect(() => {
    if (rereadSignal) void refreshSnapshot();
    // refreshSnapshot reads only the stable `api`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rereadSignal]);
  // in the embed the prompt the keyboard was in goes away with the dial: continue on the call. The in-page phone may
  // not ring yet, so this waits for its button, and gives up once the Agent does something else
  const liveDialId =
    embedded && snapshot?.interaction?.clickToCall && snapshot.interaction.state === 'ASSIGNED'
      ? snapshot.interaction.id
      : undefined;
  const dialFocusWanted = useRef(false);
  useEffect(() => {
    dialFocusWanted.current = Boolean(liveDialId);
    if (!liveDialId) return;
    const movedOn = () => {
      dialFocusWanted.current = false;
    };
    document.addEventListener('pointerdown', movedOn, true);
    document.addEventListener('keydown', movedOn, true);
    return () => {
      document.removeEventListener('pointerdown', movedOn, true);
      document.removeEventListener('keydown', movedOn, true);
    };
  }, [liveDialId]);
  useEffect(() => {
    if (!dialFocusWanted.current) return;
    const active = document.activeElement;
    if (active !== document.body && !active?.closest('.dphone-embed-call')) return;
    const target = document.querySelector<HTMLElement>('[data-dial-focus], .dp-actions button');
    if (!target) return;
    dialFocusWanted.current = false;
    target.focus();
  }, [liveDialId, dphoneState.phase]);
  const callRunning = Boolean(snapshot?.interaction?.answeredAt && !snapshot.interaction.endedAt);
  // #1044 offers count down and rooms show waiting time, so the clock also runs while chats are in hand
  const clockRunning = callRunning || chatRooms > 0 || chatOffers > 0;
  useEffect(() => {
    if (!clockRunning) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [clockRunning]);
  // #1061 a callback becomes due without any other change: keep a slow clock while callbacks are listed
  // #1073 and while the Agent looks at their shifts, so "on shift now" moves with the time
  const callbacksListed = callbacks.items.length > 0;
  const slowClock = callbacksListed || (shiftsOpen && shifts.items.length > 0);
  useEffect(() => {
    if (clockRunning || !slowClock) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [clockRunning, slowClock]);
  // #1044 the Agent's state follows the chats in hand; read it again when they change
  const chatSignature = chatState
    ? `${chatState.offers.length}|${chatState.rooms.map((room) => `${room.chat.interactionId}:${room.chat.state}`).join(',')}`
    : undefined;
  const chatSignatureSeen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (chatSignature === undefined || chatSignatureSeen.current === chatSignature) return;
    const first = chatSignatureSeen.current === undefined;
    chatSignatureSeen.current = chatSignature;
    if (!first) void refreshSnapshot();
    // refreshSnapshot reads only the stable `api`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatSignature]);
  // the room in view ended: bring its wrap-up forward, as for a call
  const chatRoomKey = chatRoom
    ? `${chatRoom.chat.interactionId}:${chatRoom.chat.state}`
    : undefined;
  useEffect(() => {
    if (!chatRoomKey) return;
    if (chatRoomKey.endsWith(':WRAPUP')) {
      setInspectorTab('wrapup');
      setInspectorOpen(true);
    }
    showListFor(chatRoomKey.split(':')[0]);
  }, [chatRoomKey]);
  // Alt+Up / Alt+Down move between rooms and Alt+Shift+A accepts the newest offer, also while typing
  useEffect(() => {
    if (!webchatEnabled) return;
    const onKey = (event: KeyboardEvent) => {
      const chats = webchatRef.current;
      if (!chats || !event.altKey || event.ctrlKey || event.metaKey) return;
      if (!event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        if (chats.state.rooms.length === 0) return;
        event.preventDefault();
        chats.store.selectRelative(event.key === 'ArrowDown' ? 1 : -1);
        setChatFocus((value) => value + 1);
      } else if (event.shiftKey && event.code === 'KeyA') {
        const offer = chats.state.offers.at(-1);
        if (!offer) return;
        event.preventDefault();
        void chats.store.accept(offer.interactionId).then((taken) => {
          if (taken) setChatFocus((value) => value + 1);
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [webchatEnabled]);
  const ownsWorkRef = useRef(ownsWork);
  ownsWorkRef.current = ownsWork;
  const workInHandRef = useRef(workInHand);
  workInHandRef.current = workInHand;

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api
      .snapshot()
      .then((nextSnapshot) => {
        if (!active || !draft.valid()) return;
        setSnapshot(nextSnapshot);
        setSnapshotError(undefined);
      })
      .catch(() => {
        if (active) setSnapshotError('snapshotLoadFailed');
      });
    return () => {
      active = false;
    };
  }, [api]);

  useEffect(() => {
    const reconnect = () => {
      setReconciledRevision(undefined);
      setNetworkRevision((revision) => revision + 1);
    };
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, []);

  useEffect(() => {
    if (!api || !sessionReady || recoveryRevision === undefined) return;
    let active = true;
    void (async () => {
      if (draft.read().intent) await checkWrapupResult();
      const next = await api.snapshot();
      if (!active || !draft.valid()) return;
      setSnapshot(next);
      setSnapshotError(undefined);
      setReconciledRevision(recoveryRevision);
    })().catch(() => {
      if (active && draft.valid()) setSnapshotError('snapshotLoadFailed');
    });
    return () => {
      active = false;
    };
  }, [api, sessionReady, recoveryRevision, networkRevision]);

  // Media may connect before the Router confirms ACTIVE. Re-read the snapshot only during this handoff window
  // to open the customer panel once the owner confirms the same work
  useEffect(() => {
    if (
      !api ||
      !sessionReady ||
      (!extensionControl && (!api.customer || snapshot?.capabilities?.workCustomerV1 !== 1)) ||
      dphoneState.phase !== 'ACTIVE' ||
      snapshot?.interaction?.state !== 'ASSIGNED' ||
      snapshot.interaction.id !== dphoneState.interactionId
    )
      return;
    const interactionId = dphoneState.interactionId;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh(attempt: number) {
      try {
        const current = await api!.snapshot();
        if (cancelled) return;
        if (current.interaction?.id === interactionId && current.interaction.state !== 'ASSIGNED') {
          setSnapshot(current);
          return;
        }
      } catch {
        // reading Cus360 does not affect Voice and can be retried during this handoff window
      }
      if (!cancelled && attempt < 11) timer = setTimeout(() => void refresh(attempt + 1), 500);
    }
    void refresh(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, sessionReady, snapshot, dphoneState, extensionControl]);

  // #1267 a colleague can call without an interaction of this Agent: ask who it is, and follow the call until it
  // is work of this Agent or over
  const callWithoutWork =
    Boolean(api?.transfers) &&
    snapshot?.capabilities?.callTransferV1 === 1 &&
    !snapshot.interaction &&
    !snapshot.consult &&
    (dphoneState.phase === 'RINGING' || dphoneState.phase === 'ACTIVE');
  useEffect(() => {
    if (!callWithoutWork) return;
    void refreshSnapshot();
    const timer = window.setInterval(() => void refreshSnapshot(), 1_500);
    return () => window.clearInterval(timer);
    // refreshSnapshot reads only the stable `api`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callWithoutWork]);

  // #1187 a D-Phone that is away (signing in again, no network) reports no end of the call, and no device event
  // follows: read the work again until it is back, or the ended call stays on screen as live
  const callWithoutDevice =
    deviceHubControl &&
    deviceReadiness !== 'READY' &&
    (snapshot?.interaction?.state === 'ACTIVE' ||
      snapshot?.interaction?.state === 'ASSIGNED' ||
      Boolean(snapshot?.consult));
  // #1359 the customer answering or hanging up a call the Agent dialled reaches the server only: no device or live
  // event tells this page, so it reads the work again while such a call is live
  const followingDial =
    Boolean(snapshot?.interaction?.clickToCall) &&
    (snapshot?.interaction?.state === 'ASSIGNED' || snapshot?.interaction?.state === 'ACTIVE');
  const rereadCall = callWithoutDevice || followingDial;
  useEffect(() => {
    if (!api || !rereadCall) return;
    let cancelled = false;
    const timer = window.setInterval(
      () => {
        const before = snapshotRef.current;
        void api
          .snapshot()
          .then((next) => {
            // anything read meanwhile is newer than this answer may be
            if (!cancelled && snapshotRef.current === before) setSnapshot(next);
          })
          // the next round tries again
          .catch(() => undefined);
      },
      followingDial ? 2_000 : 3_000,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api, rereadCall, followingDial]);

  /** #1340 how many times in a row the socket was lost, and whether the next one replaces a lost one */
  const liveLost = useRef(0);
  const liveReconnecting = useRef(false);
  /**
   * the server moved the Agent out of AVAILABLE (device lost or changed): follow it, but not with an answer read before
   * this tab opened for calls or while that request is running. It never opens calls by itself
   */
  const followServerState = (next: { agent: { state: string } }, askedAt: number) => {
    if (
      (next.agent.state === 'BREAK' || next.agent.state === 'OFFLINE') &&
      availabilityRef.current === 'AVAILABLE' &&
      !availabilityPendingRef.current &&
      askedAt > availableSinceRef.current
    ) {
      availabilityGeneration.current += 1;
      setAvailability('OFFLINE');
    }
  };

  // routing WS: with the flag on, connect only after getting the lease (with leaseId) and heartbeat over this socket
  const liveKey = enforced ? socketLeaseId : workingTab ? 'working-tab' : undefined;
  useEffect(() => {
    if (!api?.subscribeLive || !liveKey) return;
    let disposed = false;
    let detach: (() => void) | undefined;
    let reconnect: unknown;
    let silence: unknown;
    let handshake: unknown;
    /** the socket was given up: its late close says nothing anymore */
    let abandoned = false;
    let unanswered = 0;
    const timers = workerTimers() ?? window;
    const answered = () => {
      unanswered = 0;
      if (silence !== undefined) timers.clearTimeout(silence as number);
      silence = undefined;
    };
    const openAgain = () => {
      liveReconnecting.current = true;
      setLiveRetry((value) => value + 1);
    };
    const bound = () => {
      if (handshake !== undefined) timers.clearTimeout(handshake as number);
      handshake = undefined;
    };
    const scheduleReopen = () => {
      const delay = LIVE_RECONNECT_MS[Math.min(liveLost.current, LIVE_RECONNECT_MS.length - 1)]!;
      liveLost.current += 1;
      // jitter: every Agent loses the socket at once when the API restarts. Never under a second: only those timers
      // keep running in a background tab
      reconnect = timers.setTimeout(openAgain, Math.max(1_000, delay * (0.75 + Math.random() / 2)));
    };
    // every heartbeat is answered: two without one mean a dead socket the browser has not noticed
    const beat = (message: { type: 'lease:heartbeat'; leaseId: string }) => {
      unanswered += 1;
      connection.send?.(message);
      if (unanswered >= 2 && silence === undefined)
        silence = timers.setTimeout(openAgain, LIVE_SILENCE_MS);
    };
    const connection = api.subscribeLive(
      {
        onEvent: (event) => {
          // the server has bound this socket to the lease: heartbeats go over it from now on (an earlier one closes it)
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            event.type === 'workspace.session'
          ) {
            bound();
            if (enforced && connection.send)
              detach ??= leaseClient.current?.attachSocket({ send: beat });
            liveLost.current = 0;
            // events sent while the socket was down are gone: read what they would have changed
            if (liveReconnecting.current) {
              liveReconnecting.current = false;
              // the server renewed the lease when it bound it: learn the new expiry before the next check of it
              if (enforced && liveKey) beat({ type: 'lease:heartbeat', leaseId: liveKey });
              setDeviceRevision((value) => value + 1);
              void webchatRef.current?.store.refresh();
              const before = snapshotRef.current;
              const askedAt = Date.now();
              void api
                .snapshot()
                .then((next) => {
                  if (disposed || snapshotRef.current !== before) return;
                  setSnapshot(next);
                  followServerState(next, askedAt);
                })
                .catch(() => undefined);
            }
          }
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            event.type === 'customer.auth'
          ) {
            setCustomerInvalidation((value) => value + 1);
            return;
          }
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            event.type === 'webchat.changed'
          ) {
            // #1044 the event carries no chat data: read the chats again
            void webchatRef.current?.store.refresh();
            return;
          }
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            event.type === 'voice_device.changed'
          ) {
            // #1100 the event carries no device data: the panel reads the devices again
            setDeviceRevision((value) => value + 1);
            // #1106 a device change (ringing, answered, ended) usually means the call changed too, but the
            // Router confirms a moment later: re-read the snapshot until it moves, as the browser phone does
            // around its own SIP events
            if (deviceHubControl) {
              const before = snapshotRef.current?.interaction;
              const beforeConsult = snapshotRef.current?.consult;
              // only the newest chain applies: an older answer must not overwrite a newer one
              const chain = ++deviceFollowChain.current;
              const follow = (attempt: number) => {
                const askedAt = Date.now();
                void api
                  .snapshot()
                  .then((next) => {
                    if (disposed || chain !== deviceFollowChain.current) return;
                    setSnapshot(next);
                    followServerState(next, askedAt);
                    const moved =
                      next.interaction?.id !== before?.id ||
                      next.interaction?.state !== before?.state ||
                      next.consult?.status !== beforeConsult?.status;
                    if (!moved && attempt < 10) setTimeout(() => follow(attempt + 1), 500);
                  })
                  .catch(() => undefined);
              };
              follow(0);
            }
            return;
          }
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            String(event.type).startsWith('lease.')
          )
            answered();
          if (leaseClient.current?.handleSocketEvent(event)) return;
          const alert = governanceGate.apply(event);
          if (alert) setGovernanceAlert(alert);
        },
        onDisconnect: (code) => {
          if (disposed || abandoned) return;
          bound();
          setCustomerInvalidation((value) => value + 1);
          leaseClient.current?.handleSocketClosed(code);
          setGovernanceAlert(governanceGate.markDisconnected());
          // #1340 the lease heartbeats over this socket: still holding it (API restart, sleep, network, a sign-in
          // that was over) means opening it again, well within the lease's 60 seconds
          if (!enforced || leaseClient.current?.leaseId() !== liveKey) return;
          answered();
          scheduleReopen();
        },
      },
      enforced ? { leaseId: liveKey } : undefined,
    );
    liveConnectionId.current = connection.id;
    // a socket the server never binds sends no close either: give it up, work in hand or not
    if (enforced)
      handshake = timers.setTimeout(() => {
        if (leaseClient.current?.leaseId() !== liveKey) return;
        abandoned = true;
        connection.close();
        scheduleReopen();
      }, LIVE_HANDSHAKE_MS);
    return () => {
      disposed = true;
      if (reconnect !== undefined) timers.clearTimeout(reconnect as number);
      answered();
      bound();
      detach?.();
      liveConnectionId.current = undefined;
      connection.close();
    };
  }, [api, enforced, governanceGate, liveRetry, liveKey, deviceHubControl]);

  useEffect(() => {
    if (externalControl || !api || !createDphone || !remoteAudio.current) return;
    const reconciler = new EndedCallSnapshotReconciler({
      snapshot: () => api.snapshot(),
      apply: (nextSnapshot) => {
        setSnapshot(nextSnapshot);
        setSnapshotError(undefined);
      },
      onExhausted: () => setSnapshotError('snapshotLoadFailed'),
    });
    endedCallSnapshot.current = reconciler;
    let disposed = false;
    let invitationGeneration = 0;
    const phone = createDphone(remoteAudio.current, {
      onInvitation: () => {
        if (disposed) return;
        reconciler.cancel();
        const invitation = ++invitationGeneration;
        const invitationIsCurrent = () =>
          !disposed && (!extensionControl || invitation === invitationGeneration);
        void api
          ?.snapshot()
          .then(async (nextSnapshot) => {
            if (!invitationIsCurrent()) return;
            setSnapshot(nextSnapshot);
            const interaction = nextSnapshot.interaction;
            if (interaction?.state !== 'ASSIGNED' || (extensionControl && !ownsWorkRef.current)) {
              if (extensionControl) await phone.rejectInvitation();
              return;
            }
            setDphoneState(await phone.receiveInvitation(interaction.id));
          })
          .catch(() => {
            if (!invitationIsCurrent()) return;
            if (extensionControl) void phone.rejectInvitation().catch(() => undefined);
            setSnapshotError('offerConfirmFailed');
          });
      },
      onSessionEstablished: () => {
        if (!disposed) setDphoneState(phone.connected());
      },
      onSessionTerminated: () => {
        if (disposed) return;
        invitationGeneration += 1;
        const current = phone.current();
        const interactionId = 'interactionId' in current ? current.interactionId : undefined;
        setDphoneState(phone.terminated());
        setMuted(false);
        if (interactionId) void reconciler.start(interactionId);
      },
      onControlDisconnected: () => {
        if (disposed) return;
        invitationGeneration += 1;
        const current = phone.current();
        const interactionId = 'interactionId' in current ? current.interactionId : undefined;
        if (current.phase !== 'OFFLINE' && current.phase !== 'REGISTERING') {
          setDisconnectedPhoneLease(leaseClient.current?.leaseId());
        }
        availabilityGeneration.current += 1;
        mediaReadinessRef.current = 'BLOCKED';
        setMediaReadiness('BLOCKED');
        setAvailability('OFFLINE');
        void phone.stop().then((state) => {
          if (!disposed) setDphoneState(state);
        });
        if (interactionId) void reconciler.start(interactionId);
      },
      onRegistrationLost: () => {
        if (disposed) return;
        availabilityGeneration.current += 1;
        void phone.registrationLost().then(setDphoneState);
      },
      onAutoplayBlocked: () =>
        setDphoneError(extensionControl ? 'extensionAudioBlocked' : 'autoplayBlocked'),
    });
    dphone.current = phone;
    return () => {
      disposed = true;
      reconciler.cancel();
      endedCallSnapshot.current = undefined;
      dphone.current = undefined;
      void phone.stop();
    };
  }, [api, createDphone, externalControl, extensionControl]);

  useEffect(() => {
    if (import.meta.env.MODE === 'production') return;
    window.__dcontactDphone = {
      sipSessionId: () => dphone.current?.sessionId(),
      wsConnectionId: () => liveConnectionId.current,
      workSessionLeaseId: () => leaseClient.current?.leaseId(),
    };
    return () => {
      delete window.__dcontactDphone;
    };
  }, []);

  useEffect(() => {
    setWorkingTab(leaderElection.start());
    const heartbeat = window.setInterval(() => setWorkingTab(leaderElection.heartbeat()), 1_000);
    return () => {
      window.clearInterval(heartbeat);
      leaderElection.stop();
    };
  }, [leaderElection]);

  // create the lease client per effect (StrictMode mounts twice and gets a new client, with no pending answers from the old one)
  // order: after leader election has started — the origin's leader requests the lease automatically (only reduces load)
  useEffect(() => {
    if (!workSession) return;
    const client = new WorkSessionClient({
      surface: workSessionSurface,
      api: workSession,
      busy: () => workInHandRef.current,
      onAway: setLeaseAway,
      // #1333 a tab behind another window must still renew its lease every 20 seconds
      timers: workerTimers(),
    });
    leaseClient.current = client;
    const unsubscribe = client.subscribe(setLease);
    void client.start({ autoAcquire: sessionReady && leaderElection.isWorkingTab() });
    // real page close (not entering bfcache) → release the lease so somewhere else can take over immediately
    const exit = (event: PageTransitionEvent) => {
      // #1340 C1: an embed that uses the Agent's D-Phone keeps its lease over a reload of the CRM page (the lease
      // expires by itself in 60 seconds if the page never comes back), so the device stays attached
      if (!event.persisted && !keepLeaseOnExit.current) client.releaseOnExit();
    };
    window.addEventListener('pagehide', exit);
    return () => {
      window.removeEventListener('pagehide', exit);
      unsubscribe();
      client.stop();
      if (leaseClient.current === client) leaseClient.current = undefined;
    };
  }, [leaderElection, workSession, workSessionSurface]);

  useEffect(() => {
    leaseClient.current?.setAutoAcquire(sessionReady && Boolean(workingTab) && !workEnded);
  }, [workingTab, sessionReady, workEnded]);

  // got the lease = this is the work point: announce leader in the origin so other tabs do not request a duplicate lease
  const heldLeaseId = lease.phase === 'held' ? lease.lease.leaseId : undefined;
  useEffect(() => {
    if (!disconnectedPhoneLease || workInHand) return;
    if (heldLeaseId !== disconnectedPhoneLease) {
      setDisconnectedPhoneLease(undefined);
      return;
    }
    // refused while the server still counts work this page does not (a dialled call that rings), or not reached: again,
    // since the page keeps the lease alive and a phone cannot be connected until it is given back
    const timers = workerTimers() ?? window;
    let stopped = false;
    let retry: unknown;
    const release = async () => {
      const released = await leaseClient.current?.releaseIdle();
      if (stopped) return;
      if (released)
        setDisconnectedPhoneLease((current) =>
          current === disconnectedPhoneLease ? undefined : current,
        );
      else retry = timers.setTimeout(() => void release(), PHONE_LOST_RELEASE_MS);
    };
    void release();
    return () => {
      stopped = true;
      if (retry !== undefined) timers.clearTimeout(retry as number);
    };
  }, [disconnectedPhoneLease, heldLeaseId, workInHand]);
  if (heldLeaseId) customerLease.current = heldLeaseId;

  // #1158 U3: the Agent's D-Phone devices for the start page; the attached device sets the readiness too
  const voiceDevices = useVoiceDevices(
    api?.voiceDevices,
    (gateDevicesMode || (embedded && deviceHubControl)) && sessionReady,
    deviceRevision,
    heldLeaseId,
  );
  const deviceItems = voiceDevices.list?.devices;
  useEffect(() => {
    if (!deviceItems) return;
    setDeviceReadiness(readinessOf(deviceItems.find((device) => device.attached)).state);
  }, [deviceItems]);
  const [pickedDevice, setPickedDevice] = useState<string>();
  const [showMobileSetup, setShowMobileSetup] = useState(false);
  // #1158 U3: the softphone panel opened from the menu's softphone row, on any page
  const [softphoneOpen, setSoftphoneOpen] = useState(false);
  const attachedDevice = deviceItems?.find((device) => device.attached);
  /**
   * #1158 U3: the softphone panel. During work a modal would cover the call, so it opens the work page's
   * side panel (readiness tab) instead, which stays beside the call.
   */
  const openSoftphone = () => {
    if (snapshotRef.current?.interaction) {
      navigateWorkspaceRoute({ view: 'agent' });
      setInspectorTab('readiness');
      setInspectorOpen(true);
      return;
    }
    setSoftphoneOpen(true);
  };
  const chosenDevice =
    pickedDevice && deviceItems?.some((device) => device.deviceId === pickedDevice && device.online)
      ? pickedDevice
      : deviceItems
        ? preselectDevice(deviceItems, rememberedDeviceId())
        : undefined;
  const chosenDeviceItem = deviceItems?.find((device) => device.deviceId === chosenDevice);
  const chosenDeviceRef = useRef(chosenDevice);
  chosenDeviceRef.current = chosenDevice;
  const gateRef = useRef(gate);
  gateRef.current = gate;
  // a switch in the softphone panel is the Agent's choice too: remember it for the next lease
  const attachedDeviceId = attachedDevice?.deviceId;
  useEffect(() => {
    if (gateDevicesMode && attachedDeviceId) rememberDevice(attachedDeviceId);
  }, [gateDevicesMode, attachedDeviceId]);

  /**
   * #1158 U3: the lease holds the attached device, so a new lease starts without one — attach the device the
   * Agent chose, then wait for it to register (it gets the lease's SIP credential after the attach)
   */
  async function attachChosenDevice(leaseId: string, waitReady: boolean): Promise<'ok' | 'phone'> {
    const devices = api?.voiceDevices;
    if (!gateDevicesMode || !devices) return 'ok';
    try {
      const current = await voiceDevices.refresh();
      // on the start page the Agent's pick; later (status change, resume) keep the attached device, else
      // the one chosen last time — never switch back to an old pick behind the Agent's back
      const deviceId =
        (gateRef.current === 'open' ? chosenDeviceRef.current : undefined) ??
        current?.attachedDeviceId ??
        (current ? preselectDevice(current.devices, rememberedDeviceId()) : undefined);
      if (!deviceId) return 'phone';
      if (current && current.attachedDeviceId !== deviceId)
        await devices.attach(leaseId, deviceId, current.attachedDeviceId);
      rememberDevice(deviceId);
      if (!waitReady) return 'ok';
      for (let attempt = 0; attempt < DEVICE_READY_ATTEMPTS; attempt += 1) {
        const list = await voiceDevices.refresh();
        const attached = list?.devices.find((device) => device.attached);
        const readiness = readinessOf(attached).state;
        setDeviceReadiness(readiness);
        deviceReadinessRef.current = readiness;
        if (readiness === 'READY') return 'ok';
        if (attached && !attached.online) return 'phone';
        await new Promise((resolve) => setTimeout(resolve, DEVICE_READY_POLL_MS));
      }
    } catch {
      // the failure below says what to fix; the device panel shows the server's reason
    }
    return 'phone';
  }
  const onLeaseChangeRef = useRef(onLeaseChange);
  onLeaseChangeRef.current = onLeaseChange;
  useEffect(() => onLeaseChangeRef.current?.(heldLeaseId), [heldLeaseId]);
  useEffect(() => {
    if (!enforced) return;
    if (heldLeaseId) {
      leaderElection.claim();
      setWorkingTab(true);
      setSocketLeaseId(heldLeaseId);
      return;
    }
    // lost the lease: stop taking new work immediately; the old WS stays until the work in hand ends (the server no longer sends offers)
    setAvailability('OFFLINE');
    if (!workInHand) setSocketLeaseId(undefined);
    availabilityGeneration.current += 1;
  }, [enforced, heldLeaseId, leaderElection, workInHand]);

  useEffect(() => {
    if (mediaOwner !== false) return;
    for (const track of mediaStream.current?.getTracks() ?? []) track.stop();
    mediaStream.current = undefined;
    setMediaReadiness('UNCHECKED');
    setAvailability('OFFLINE');
    void dphone.current?.stop().then(setDphoneState);
  }, [mediaOwner]);

  useEffect(
    () => () => {
      for (const track of mediaStream.current?.getTracks() ?? []) track.stop();
    },
    [],
  );

  /** return the result to the prepare-to-take-calls step of the status picker (#938) so it knows whether the mic or the phone failed */
  async function checkMediaReadiness(): Promise<'ok' | 'mic' | 'phone' | 'skipped'> {
    if (
      externalControl ||
      // through the ref: the start page calls this right after taking the lease, before a new render
      !ownsWorkRef.current ||
      (extensionControl &&
        (signOutLosesWork ||
          disconnectedPhoneLease ||
          mediaReadinessRef.current === 'CHECKING' ||
          dphone.current?.current().phase !== 'OFFLINE'))
    )
      return 'skipped';
    if (extensionControl) mediaReadinessRef.current = 'CHECKING';
    availabilityGeneration.current += 1;
    setMediaReadiness('CHECKING');
    setMediaError(undefined);
    try {
      if (!extensionControl) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: micConstraint(devicePreferences.devices()),
        });
        for (const track of mediaStream.current?.getTracks() ?? []) track.stop();
        mediaStream.current = stream;
        for (const track of stream.getTracks()) {
          track.addEventListener(
            'ended',
            () => {
              availabilityGeneration.current += 1;
              mediaReadinessRef.current = 'BLOCKED';
              setAvailability('OFFLINE');
              setMediaReadiness('BLOCKED');
              setMediaError('micEnded');
              void dphone.current?.stop().then(setDphoneState);
            },
            { once: true },
          );
        }
      }
      if (!extensionControl) setMediaReadiness('READY');
    } catch {
      setAvailability('OFFLINE');
      setMediaReadiness('BLOCKED');
      setMediaError('micBlocked');
      setDphoneState({ phase: 'OFFLINE' });
      return 'mic';
    }

    if (api && dphone.current) {
      setDphoneError(undefined);
      try {
        const workSessionLeaseId = leaseClient.current?.leaseId();
        if (!workSessionLeaseId) throw new Error('work-session lease is required for SIP');
        const sipLease = await api.sipCredentials(workSessionLeaseId);
        // register SIP only if this is still the work point (flag on = still holds the work-session lease) right now
        if (!ownsWorkRef.current || leaseClient.current?.leaseId() !== workSessionLeaseId) {
          if (extensionControl) setMediaReadiness('UNCHECKED');
          setDphoneState({ phase: 'OFFLINE' });
          return 'phone';
        }
        setDphoneState({ phase: 'REGISTERING', telephonyNodeId: sipLease.telephonyNodeId });
        const phone = dphone.current;
        const state = await phone.start(sipLease, { ownsWorkingTab: true, mediaReady: true });
        if (
          extensionControl &&
          (dphone.current !== phone ||
            !ownsWorkRef.current ||
            leaseClient.current?.leaseId() !== workSessionLeaseId)
        ) {
          await phone.stop();
          if (dphone.current === phone) setMediaReadiness('UNCHECKED');
          return 'phone';
        }
        setDphoneState(state);
        if (extensionControl) setMediaReadiness('READY');
        return state.phase === 'READY' ? 'ok' : 'phone';
      } catch {
        setAvailability('OFFLINE');
        setDphoneState({ phase: 'OFFLINE' });
        if (extensionControl) {
          setMediaReadiness('BLOCKED');
          await dphone.current?.stop();
        }
        setDphoneError('registerFailed');
        return 'phone';
      }
    }
    return 'ok';
  }

  // #1106 the server moves the Agent out of AVAILABLE when the attached D-Phone drops; follow it here
  useEffect(() => {
    if (!deviceHubControl || deviceReadiness === 'READY' || availability !== 'AVAILABLE') return;
    availabilityGeneration.current += 1;
    setAvailability('OFFLINE');
  }, [deviceHubControl, deviceReadiness, availability]);

  // #1340 C1: an embed that got its lease back after a CRM reload is still open for calls on the server: follow it
  // once per lease, so the Agent is not asked to press "open for calls" again
  const alignedLease = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!embedded || !deviceHubControl || !heldLeaseId || !snapshot) return;
    if (alignedLease.current === heldLeaseId) return;
    if (!['AVAILABLE', 'RESERVED', 'BUSY', 'ACW'].includes(snapshot.agent.state)) {
      alignedLease.current = heldLeaseId;
      return;
    }
    // wait for the attached device to say it is ready
    if (deviceReadiness !== 'READY' || availabilityPending) return;
    alignedLease.current = heldLeaseId;
    if (availability === 'OFFLINE') {
      availabilityGeneration.current += 1;
      setAvailability('AVAILABLE');
    }
  }, [
    embedded,
    deviceHubControl,
    heldLeaseId,
    snapshot,
    availability,
    availabilityPending,
    deviceReadiness,
  ]);

  /** #1106 the phone that has to be ready before taking work: the attached D-Phone in device-hub mode */
  const phoneReadyForWork = deviceHubControl
    ? deviceReadiness === 'READY'
    : mediaReadiness === 'READY' && !(api && dphoneState.phase !== 'READY');

  async function becomeAvailable() {
    if (
      (externalControl && !deviceHubControl) ||
      availabilityPending ||
      !ownsWork ||
      !phoneReadyForWork
    )
      return;
    setAvailabilityPending(true);
    setAvailabilityError(undefined);
    const generation = availabilityGeneration.current;
    try {
      if (api) {
        const leaseId = leaseClient.current?.leaseId();
        if (!leaseId) throw new Error('work-session lease is required');
        await api.becomeAvailable(leaseId);
        if (
          generation !== availabilityGeneration.current ||
          !ownsWorkRef.current ||
          leaseClient.current?.leaseId() !== leaseId
        )
          return;
        // #1106 the server checked the attached D-Phone; the browser phone is not used in this mode
        if (!deviceHubControl) {
          const phonePhase = dphone.current?.current().phase;
          if (
            mediaReadinessRef.current !== 'READY' ||
            !phonePhase ||
            !['READY', 'RINGING', 'CONNECTING', 'ACTIVE', 'HELD'].includes(phonePhase)
          )
            return;
        }
      }
      setAvailability('AVAILABLE');
    } catch (error) {
      setAvailability('OFFLINE');
      // #1112: a Phone call holds the voice; say so instead of a generic failure
      setAvailabilityError(
        error instanceof AgentApiError && error.code === 'PHONE_CALL_ACTIVE'
          ? 'availabilityPhoneCall'
          : 'availabilityFailed',
      );
    } finally {
      setAvailabilityPending(false);
    }
  }

  async function refreshSnapshot() {
    if (!api) return;
    try {
      setSnapshot(await api.snapshot());
    } catch {
      // the regular snapshot round will retry by itself
    }
  }

  /**
   * #938 minimal prepare-to-take-calls steps: work point → mic → phone → open for calls
   * used both when choosing Ready on the status picker page and when changing to Ready in the status selector
   */
  async function goReady(
    mark: (step: PrepStep, status: PrepStatus) => void,
  ): Promise<PrepFailure | undefined> {
    mark('lease', 'run');
    const leaseId = leaseClient.current?.leaseId();
    if (!api || !leaseId || !ownsWorkRef.current) {
      mark('lease', 'fail');
      return 'lease';
    }
    mark('lease', 'done');
    if (deviceHubControl) {
      // #1106 the attached D-Phone holds the microphone and the line
      mark('mic', 'done');
      if (gateDevicesMode) {
        mark('phone', 'run');
        if ((await attachChosenDevice(leaseId, true)) !== 'ok') {
          mark('phone', 'fail');
          return 'phone';
        }
      } else if (deviceReadinessRef.current !== 'READY') {
        mark('phone', 'fail');
        return 'phone';
      }
    } else if (
      mediaReadinessRef.current !== 'READY' ||
      dphone.current?.current().phase !== 'READY'
    ) {
      mark('mic', 'run');
      const outcome = await checkMediaReadiness();
      if (outcome === 'mic') {
        mark('mic', 'fail');
        return 'mic';
      }
      mark('mic', 'done');
      mark('phone', 'run');
      if (outcome !== 'ok' || dphone.current?.current().phase !== 'READY') {
        mark('phone', 'fail');
        return 'phone';
      }
    } else mark('mic', 'done');
    mark('phone', 'done');
    mark('ready', 'run');
    try {
      await api.becomeAvailable(leaseId);
      setAvailability('AVAILABLE');
    } catch (error) {
      mark('ready', 'fail');
      // #1112: a Phone call holds the voice; customer work waits until it ends
      return error instanceof AgentApiError && error.code === 'PHONE_CALL_ACTIVE'
        ? 'phoneCall'
        : 'ready';
    }
    mark('ready', 'done');
    return undefined;
  }

  /** Not Ready keeps the phone, Offline releases the phone and mic (owner decision item 5) */
  async function applyStatus(
    choice: StatusChoice,
    mark: (step: PrepStep, status: PrepStatus) => void = () => undefined,
  ): Promise<PrepFailure | 'change' | undefined> {
    if (!api?.setAgentState) return 'change';
    if (choice.state === 'AVAILABLE') {
      const failure = await goReady(mark);
      if (!failure) {
        rememberStatusChoice(choice);
        if (shellV3 && snapshotRef.current)
          writeWorkingMarker({
            choice,
            agentId: snapshotRef.current.agent.id,
            leaseId: leaseClient.current?.leaseId(),
          });
      }
      void refreshSnapshot();
      return failure;
    }
    const leaseId = leaseClient.current?.leaseId();
    if (!leaseId) return 'lease';
    // #1158 U3: Not Ready keeps the phone — the chosen D-Phone is attached so it rings once the Agent is Ready
    if (choice.state === 'BREAK') await attachChosenDevice(leaseId, false);
    try {
      await api.setAgentState(leaseId, choice);
    } catch {
      return 'change';
    }
    availabilityGeneration.current += 1;
    setAvailability('OFFLINE');
    if (choice.state === 'OFFLINE') {
      if (dphone.current) setDphoneState(await dphone.current.stop());
      for (const track of mediaStream.current?.getTracks() ?? []) track.stop();
      mediaStream.current = undefined;
      setMediaReadiness('UNCHECKED');
    }
    rememberStatusChoice(choice);
    if (shellV3 && snapshotRef.current)
      writeWorkingMarker({ choice, agentId: snapshotRef.current.agent.id, leaseId });
    void refreshSnapshot();
    return undefined;
  }

  async function enterFromGate(choice: StatusChoice) {
    setPrep({ preparing: true, steps: {} });
    // #1158 U3: "end of work" released the lease; starting again takes it back when nobody else holds it
    const leasePhase = leaseClient.current?.current().phase;
    setWorkEnded(false);
    if (shellV3 && enforced && (leasePhase === 'standby' || leasePhase === 'idle')) {
      leaderElection.claim();
      setWorkingTab(true);
      await leaseClient.current?.acquire();
      await waitForOwnership();
    }
    const failure = await applyStatus(choice, (step, status) =>
      setPrep((current) => ({ ...current, steps: { ...current.steps, [step]: status } })),
    );
    if (failure) {
      setPrep((current) => ({
        ...current,
        preparing: false,
        failure: failure === 'change' ? 'ready' : failure,
      }));
      return;
    }
    setPrep({ preparing: false, steps: {} });
    setPickedDevice(undefined);
    setGate('done');
  }

  /**
   * #1158 U3: "End work" — Offline (releases the phone and mic), give the lease back so another place can
   * take work, and return to the start page without signing out. Not while work is in hand.
   */
  async function endWork() {
    if (signOutLosesWork || endingWork) return;
    setEndingWork(true);
    setStatusError(undefined);
    const failure = await applyStatus({ state: 'OFFLINE' });
    if (failure) {
      setEndingWork(false);
      setStatusError('endWork');
      return;
    }
    writeWorkingMarker(undefined);
    setWorkEnded(true);
    const released = await leaseClient.current?.releaseIdle();
    setEndingWork(false);
    if (!released) {
      // the lease is still this page's (or expires by itself): say so instead of a start page that cannot start
      setWorkEnded(false);
      setStatusError('endWork');
      return;
    }
    rememberOwnLease(undefined);
    setResumeGrace(false);
    if (embedded) setFocusStart((value) => value + 1);
    setPrep({ preparing: false, steps: {} });
    setGate('open');
  }

  /** the lease arrived in the client; wait for the render that makes this page the work point */
  async function waitForOwnership() {
    for (let attempt = 0; attempt < 40 && !ownsWorkRef.current; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // #1158 U3: the lease this tab held before a reload (start page or working) is taken back without asking:
  // its release may not have reached the server yet. Read once per load; a duplicated tab has none.
  const reclaimId = useRef(shellV3 ? reclaimableLease(Date.now()) : undefined);
  useEffect(() => {
    if (shellV3 && heldLeaseId) rememberOwnLease(heldLeaseId);
  }, [shellV3, heldLeaseId]);
  useEffect(() => {
    const id = reclaimId.current;
    if (!id || lease.phase !== 'standby' || lease.holder?.leaseId !== id || lease.holder.busy)
      return;
    reclaimId.current = undefined;
    leaderElection.claim();
    setWorkingTab(true);
    void leaseClient.current?.takeover();
  }, [lease, leaderElection]);

  // #1158 U3: resume once the lease is back; someone else holding it = the start page says so
  useEffect(() => {
    if (!resuming || resumeStarted.current) return;
    if (lease.phase === 'standby' || lease.phase === 'error') {
      const holder = lease.phase === 'standby' ? lease.holder : undefined;
      // this tab's own lease from before the reload: the reclaim below takes it back, wait for it
      // (the reclaim effect runs first and clears its ref, so the marker's lease id counts too)
      if (
        holder &&
        !holder.busy &&
        (holder.leaseId === reclaimId.current || holder.leaseId === resuming.leaseId)
      )
        return;
      // nobody holds the work (another tab of this browser leads, or the release arrived late): take it once
      if (lease.phase === 'standby' && !holder && !resumeAcquired.current) {
        resumeAcquired.current = true;
        leaderElection.claim();
        setWorkingTab(true);
        void leaseClient.current?.acquire();
        return;
      }
      setResuming(undefined);
      setGate('open');
      return;
    }
    if (lease.phase !== 'held') return;
    resumeStarted.current = true;
    const choice = resuming.choice;
    void (async () => {
      await waitForOwnership();
      const failure = await applyStatus(choice);
      setResuming(undefined);
      if (failure) {
        setPrep({
          preparing: false,
          steps: {},
          failure: failure === 'change' ? 'ready' : failure,
        });
        setGate('open');
      }
    })();
    // applyStatus reads refs; re-running on its identity would resume twice
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resuming, lease]);

  async function changeStatus(choice: StatusChoice) {
    // #1044 chats in hand are finished first; the after-work status stops new ones meanwhile
    if (choice.state !== 'AVAILABLE' && (webchatRef.current?.state.rooms.length ?? 0) > 0) {
      setStatusError('chatBusy');
      return;
    }
    setStatusPending(true);
    setStatusError(undefined);
    const failure = await applyStatus(choice);
    setStatusPending(false);
    if (failure) setStatusError(failure);
  }

  async function changeAfterWork(afterWork: AfterWork) {
    if (!api?.setAfterWork) return;
    setStatusPending(true);
    setStatusError(undefined);
    try {
      await api.setAfterWork(afterWork);
      await refreshSnapshot();
    } catch {
      setStatusError('change');
    } finally {
      setStatusPending(false);
    }
  }

  async function acceptCall() {
    if (
      !acceptingSession ||
      wrapupPending ||
      wrapupUnknown ||
      (extensionControl && (!ownsWorkRef.current || !leaseClient.current?.leaseId())) ||
      !dphone.current ||
      dphone.current.current().phase !== 'RINGING'
    )
      return;
    try {
      setDphoneError(undefined);
      setDphoneState(await dphone.current.accept());
    } catch {
      setDphoneError(extensionControl ? 'extensionCallFailed' : 'offerConfirmFailed');
    }
  }

  /** device-hub mode: the attached D-Phone answers, so the popup sends it the command */
  async function acceptOnDevice(interactionId: string) {
    const devices = api?.voiceDevices;
    if (!devices || lease.phase !== 'held') return;
    setDeviceAccept({ interactionId, phase: 'pending' });
    let applied = false;
    try {
      const result = await devices.command(lease.lease.leaseId, {
        commandId: crypto.randomUUID(),
        action: 'accept',
        interactionId,
      });
      applied = result.outcome === 'APPLIED';
    } catch {
      // shown in the popup below
    }
    setDeviceAccept({ interactionId, phase: applied ? 'applied' : 'failed' });
    if (applied) void refreshSnapshot();
  }

  // #1061 the Agent pressed "Call" on a callback: D-Phone rings with that call, answer it for them
  useEffect(() => {
    if (dphoneState.phase !== 'RINGING' || Date.now() > callbackAutoAnswerUntil.current) return;
    callbackAutoAnswerUntil.current = 0;
    setAutoAnswering(true);
    void acceptCall().finally(() => setAutoAnswering(false));
    // only the ringing edge matters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dphoneState.phase]);

  async function callbackCommand<T>(
    item: AgentCallback,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    setCallbackBusy(item.id);
    try {
      return await work();
    } catch (error) {
      toastQueue.add(
        { title: t(`callback.error.${callbackErrorKey(error).key}`), tone: 'critical' },
        { timeout: 8000 },
      );
      return undefined;
    } finally {
      setCallbackBusy(null);
      void refreshCallbacks();
    }
  }

  function callbackName(item: AgentCallback) {
    return item.customerVisible
      ? (item.contactName ?? item.number ?? '')
      : t('callback.customerHiddenShort');
  }

  async function dialCallback(item: AgentCallback) {
    if (!callbacksApi) return;
    const result = await callbackCommand(item, () =>
      callbacksApi.dial(item.id, { commandId: crypto.randomUUID(), expectedVersion: item.version }),
    );
    if (!result) return;
    if (result.status === 'DIALING') {
      callbackAutoAnswerUntil.current = Date.now() + 25_000;
      toastQueue.add({ title: t('callback.dialingToast'), tone: 'info' }, { timeout: 6000 });
      void refreshSnapshot();
      return;
    }
    const message =
      result.status === 'DEFERRED'
        ? t('callback.deferredToast', { when: callbackWhen(result.requestedFor) })
        : result.status === 'BLOCKED'
          ? t('callback.blockedToast', {
              reason: t(`callback.error.${governanceBlockKey(result.reasonCode)}`),
            })
          : t('callback.reviewToast');
    toastQueue.add(
      { title: message, tone: result.status === 'BLOCKED' ? 'critical' : 'attention' },
      { timeout: 10000 },
    );
  }

  async function rescheduleCallback(item: AgentCallback, requestedFor: string) {
    if (!callbacksApi) return false;
    const result = await callbackCommand(item, () =>
      callbacksApi.reschedule(item.id, {
        commandId: crypto.randomUUID(),
        expectedVersion: item.version,
        requestedFor,
      }),
    );
    if (!result) return false;
    callbackNoticed.current.delete(noticeKey(item));
    toastQueue.add(
      {
        title: t('callback.rescheduledToast', {
          name: callbackName(item),
          when: callbackWhen(requestedFor),
        }),
        tone: 'success',
      },
      { timeout: 6000 },
    );
    return true;
  }

  async function cancelCallback(item: AgentCallback) {
    if (!callbacksApi) return false;
    const result = await callbackCommand(item, () =>
      callbacksApi.cancel(item.id, {
        commandId: crypto.randomUUID(),
        expectedVersion: item.version,
      }),
    );
    if (!result) return false;
    toastQueue.add(
      { title: t('callback.cancelledToast', { name: callbackName(item) }), tone: 'success' },
      { timeout: 6000 },
    );
    return true;
  }

  function toggleMute() {
    if (!dphone.current) return;
    const next = !muted;
    dphone.current.setMuted(next);
    setMuted(next);
  }

  async function toggleHold() {
    if (!dphone.current) return;
    if (dphoneState.phase === 'ACTIVE') {
      setDphoneState(await dphone.current.hold());
      return;
    }
    if (dphoneState.phase === 'HELD') setDphoneState(await dphone.current.resume());
  }

  async function sendDtmf(value: string) {
    if (!dphone.current || dphoneState.phase !== 'ACTIVE') return;
    setDphoneState(await dphone.current.sendDtmf(value));
  }

  async function hangup() {
    if (!dphone.current) return;
    const phone = dphone.current;
    const reconciler = endedCallSnapshot.current;
    const stillCurrent = reconciler?.checkpoint();
    const current = phone.current();
    const interactionId = 'interactionId' in current ? current.interactionId : undefined;
    let nextState: DphoneState;
    try {
      setDphoneError(undefined);
      nextState = await phone.hangup();
    } catch {
      setDphoneError(extensionControl ? 'extensionCallFailed' : 'offerConfirmFailed');
      return;
    }
    if (dphone.current !== phone || !stillCurrent?.()) return;
    setDphoneState(nextState);
    setMuted(false);
    if (interactionId) void reconciler?.start(interactionId);
  }

  async function acceptWrapupResult(result: WrapupResultV1, ownCommand: boolean) {
    if (!draft.valid()) return;
    const typed = draft.read().note.replace(/\r\n/g, '\n').trim();
    const lost = result.autoClosed && typed && typed !== draft.read().template;
    draft.update({ unsavedNote: lost && typed !== result.note ? typed : undefined });
    setSavedWrapup(result);
    setWrapupAlreadyCompleted(!ownCommand);
    setWrapupUnknown(false);
    draft.update({ intent: undefined });
    setWrapupDisposition(undefined);
    setWrapupDispositionId(undefined);
    setWrapupNote('');
    const interaction = draft.read().interaction;
    if (ownCommand && interaction?.id === result.interactionId && !draft.read().reported) {
      draft.update({ reported: true });
      const event: WorkspaceCallEvent = {
        type: 'wrapup.completed',
        interaction,
        disposition: result.disposition,
      };
      void Promise.resolve()
        .then(() => onCallEventRef.current?.(event))
        .catch(() => undefined);
    }
    try {
      const next = await api!.snapshot();
      if (draft.valid()) setSnapshot(next);
    } catch {
      if (draft.valid()) setSnapshotError('snapshotLoadFailed');
    }
  }

  async function submitWrapup(timedOut = false) {
    const interaction = wrapupTarget;
    if (!sessionReady || !api || !interaction || interaction.state !== 'WRAPUP') return;
    if (interaction.voiceWrapupPolicy === 'VOICE_NOTE_V1') {
      if (
        draft.read().inFlight ||
        choicesState.status === 'loading' ||
        choicesState.status === 'error' ||
        snapshot?.capabilities?.voiceWrapupV1 !== 1 ||
        !api.submitWrapupV1
      )
        return;
      // when the time is up, what is there is saved as far as it can be
      const note = !timedOut
        ? normalizedNote
        : normalizedNote === wrapupState.template
          ? ''
          : [...normalizedNote.replace(UNSTORABLE, '')].slice(0, 2000).join('').trim();
      if ((!timedOut && !validNote) || [...note].length > 2000 || note.search(UNSTORABLE) >= 0)
        return;
      let outcome: { disposition?: string; dispositionId?: string } | null;
      if (choicesState.status === 'ready')
        outcome = choiceForSubmit(choicesState.choices, wrapupDispositionId);
      else outcome = wrapupDisposition ? { disposition: wrapupDisposition } : null;
      const existing = draft.read().intent;
      if (!existing && !outcome) return;
      const intent: WrapupIntentV1 = existing ?? {
        interactionId: interaction.id,
        ...outcome,
        note,
        commandId: crypto.randomUUID(),
        ...(timedOut ? { timedOut: true as const } : {}),
      };
      draft.update({ intent, interaction, inFlight: true });
      setWrapupPending(true);
      setWrapupError(undefined);
      try {
        const result = await api.submitWrapupV1(intent);
        if (
          result.interactionId !== intent.interactionId ||
          result.note !== intent.note ||
          !resultMatchesIntent(result, intent)
        )
          throw new Error('Unexpected wrapup result');
        await acceptWrapupResult(result, true);
      } catch (error) {
        if (
          error instanceof AgentApiError &&
          !wrapupUnknown &&
          error.status >= 400 &&
          error.status < 500 &&
          error.code !== 'INTERACTION_ALREADY_COMPLETED'
        ) {
          draft.update({ intent: undefined });
          setWrapupUnknown(false);
          if (error.code === 'DISPOSITION_NOT_OFFERED') {
            // the choice was disabled meanwhile: reload the list and ask again
            setWrapupDispositionId(undefined);
            refocusDisposition.current = true;
            reloadChoices();
            setWrapupError('dispositionNotOffered');
          } else if (error.code === 'WRAPUP_LIMIT_NOT_REACHED') {
            // an Admin changed the limit meanwhile: read what is left
            reloadChoices();
          } else setWrapupError('wrapupFailed');
        } else {
          setWrapupUnknown(true);
        }
      } finally {
        draft.update({ inFlight: false });
        setWrapupPending(false);
      }
      return;
    }
    if (!wrapupDisposition) return;
    setWrapupPending(true);
    setWrapupError(undefined);
    try {
      await api.submitWrapup({
        interactionId: interaction.id,
        disposition: wrapupDisposition,
        commandId: crypto.randomUUID(),
      });
      onCallEventRef.current?.({
        type: 'wrapup.completed',
        interaction,
        disposition: wrapupDisposition,
      });
      setSnapshot(await api.snapshot());
      setWrapupDisposition(undefined);
    } catch {
      setWrapupError('wrapupFailed');
    } finally {
      setWrapupPending(false);
    }
  }

  /** AM2.2 this page could not save in time, so the server closed the call: show what it recorded */
  async function showAutoClosed() {
    const { intent, inFlight } = draft.read();
    if (!api?.wrapupResult || !wrapupTarget || intent || inFlight) return;
    try {
      await acceptWrapupResult(await api.wrapupResult(wrapupTarget.id), false);
    } catch {
      // not closed yet, or still offline: asked again shortly
    }
  }

  // AM2.2 the queue's time limit. Of several open pages the one with something to save goes first; an untouched
  // one could otherwise close the work with an empty note before it
  const wrapupOpen =
    wrapupTarget?.state === 'WRAPUP' && savedWrapup?.interactionId !== wrapupTarget.id;
  const wrapupClosesAt =
    wrapupOpen && choicesState.status === 'ready' ? choicesState.choices.closesAt : undefined;
  const wrapupTouched =
    !!wrapupDispositionId ||
    (!!wrapupNote.trim() &&
      wrapupNote.replace(/\r\n/g, '\n').trim() !== (wrapupState.template ?? ''));
  const settleUntouched = useRef<() => Promise<void>>(async () => undefined);
  settleUntouched.current = async () => {
    await showAutoClosed();
    if (!draft.read().result && !draft.read().intent) await submitWrapup(true);
  };
  const untouchedTimer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(untouchedTimer.current), [wrapupClosesAt]);
  useWrapupLimit(
    wrapupClosesAt,
    () => {
      // a save already on its way, or one with an unknown outcome, stands
      if (draft.read().intent) return;
      refocusSaved.current = !!wrapupFormRef.current?.contains(document.activeElement);
      if (wrapupTouched) void submitWrapup(true);
      else if (workingTab)
        untouchedTimer.current = window.setTimeout(
          () => void settleUntouched.current(),
          UNTOUCHED_WAIT_MS,
        );
    },
    () => {
      if (draft.read().intent)
        void checkWrapupResult().then(() => {
          if (draft.read().intent) return submitWrapup(true);
        });
      else if (wrapupTouched || workingTab) void settleUntouched.current();
      else void showAutoClosed();
    },
  );

  async function checkWrapupResult() {
    const intent = draft.read().intent;
    if (!intent || !api?.wrapupResult || !api.wrapupCommand || draft.read().inFlight) return;
    draft.update({ inFlight: true });
    setWrapupPending(true);
    draft.update({ reconciling: true });
    try {
      let commandCommitted = false;
      try {
        await api.wrapupCommand(intent.interactionId, intent.commandId);
        commandCommitted = true;
      } catch (error) {
        if (
          !(error instanceof AgentApiError) ||
          error.status !== 404 ||
          error.code !== 'COMMAND_NOT_FOUND'
        )
          throw error;
      }
      const result = await api.wrapupResult(intent.interactionId);
      if (result.interactionId !== intent.interactionId)
        throw new Error('Unexpected wrapup result');
      if (!commandCommitted) {
        try {
          await api.wrapupCommand(intent.interactionId, intent.commandId);
          commandCommitted = true;
        } catch (error) {
          if (
            !(error instanceof AgentApiError) ||
            error.status !== 404 ||
            error.code !== 'COMMAND_NOT_FOUND'
          )
            throw error;
        }
      }
      if (commandCommitted && (result.note !== intent.note || !resultMatchesIntent(result, intent)))
        throw new Error('Unexpected wrapup result');
      await acceptWrapupResult(result, commandCommitted);
    } catch {
      setWrapupUnknown(true);
    } finally {
      draft.update({ reconciling: false });
      draft.update({ inFlight: false });
      setWrapupPending(false);
    }
  }

  function moveWorkHere() {
    leaderElection.claim();
    setWorkingTab(true);
  }

  // ── dphone: commands from the widget or the detached window enter the same way ──────────────────────────────
  const commandRef = useRef<(command: DphoneCommand) => void>(() => undefined);
  commandRef.current = (command) => {
    if (command.type === 'accept') void acceptCall();
    else if (command.type === 'hangup') {
      // #1359: turning down the own leg of an own dial: the customer is never called
      if (
        snapshotRef.current?.interaction?.clickToCall &&
        dphone.current?.current().phase === 'RINGING'
      )
        void dphone.current.rejectInvitation();
      else void hangup();
    } else if (extensionControl) return;
    else if (command.type === 'toggleMute') toggleMute();
    else if (command.type === 'toggleHold') void toggleHold();
    else void sendDtmf(command.value);
  };
  const dispatch = (command: DphoneCommand) => commandRef.current(command);

  // #1359: a call the Agent dialled, and how far it got: it has no queue and is nobody's incoming call
  const ownDial = snapshot?.interaction?.clickToCall ? snapshot.interaction : undefined;
  const dialOutgoing = ownDial ? { outgoing: true, connected: Boolean(ownDial.answeredAt) } : {};

  // #1359: before the customer answers: the own leg rings, or it is up and the customer is being called
  const ownLeg = deviceHubControl
    ? attachedDevice?.status?.call
    : dphoneState.phase === 'RINGING'
      ? 'RINGING'
      : dphoneState.phase === 'ACTIVE' || dphoneState.phase === 'HELD'
        ? 'ACTIVE'
        : undefined;
  const dialStageKey =
    ownLeg === 'RINGING'
      ? ('phase.OUTGOING_RINGING' as const)
      : ownLeg === 'ACTIVE'
        ? ('phase.OUTGOING_CALLING' as const)
        : ('phase.OUTGOING_ACTIVE' as const);
  const view: DphoneView = {
    phase: dphoneState.phase,
    caller: snapshot?.interaction?.caller ?? null,
    queueName: ownDial ? null : (snapshot?.interaction?.queue?.name ?? null),
    muted,
    ...dialOutgoing,
    locale,
  };

  // host of the detached window — only the work point in shell mode (flag off = old working tab; on = holder of the lease
  // or still has a call in hand); losing the work point while idle → close the bridge and the detached window
  const host = useRef<ReturnType<typeof createDphoneHost>>(undefined);
  useEffect(() => {
    if (externalControl || extensionControl || !inShell || !mediaOwner) return;
    const bridge = createDphoneHost({
      onCommand: (command) => commandRef.current(command),
      // bye does not clear the id: a detached window that reloads sends hello with the same id and reconnects
      onRemotePresence: (present) => setDetached(present),
      expectedRemote: () => remoteId.current,
    });
    host.current = bridge;
    return () => {
      bridge.recall();
      bridge.close();
      host.current = undefined;
      setDetached(false);
    };
  }, [inShell, mediaOwner, externalControl, extensionControl]);

  const viewKey = JSON.stringify(view);
  useEffect(() => {
    host.current?.publish(JSON.parse(viewKey) as DphoneView);
  }, [viewKey, detached]);

  // the detached window was closed without sending bye (e.g. the browser closed immediately) — the widget returns to the page itself
  useEffect(() => {
    if (!detached) return;
    const timer = window.setInterval(() => {
      if (popup.current?.closed) {
        popup.current = null;
        remoteId.current = undefined;
        setDetached(false);
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [detached]);

  function detach() {
    const id = crypto.randomUUID();
    const url = new URL('/dphone', window.location.origin);
    const tenant = new URL(window.location.href).searchParams.get('tenant');
    if (tenant) url.searchParams.set('tenant', tenant);
    url.searchParams.set('remote', id);
    remoteId.current = id;
    popup.current = window.open(url, 'dcontact-dphone', 'popup=yes,width=380,height=640');
    // popup blocked: keep the widget in the current page, nothing changes
    if (popup.current) setDetached(true);
    else remoteId.current = undefined;
  }

  function attach() {
    host.current?.recall();
    popup.current?.close();
    popup.current = null;
    remoteId.current = undefined;
    setDetached(false);
  }

  function changeSize(next: DphoneSize) {
    setDphoneSize(next);
    try {
      localStorage.setItem(SIZE_KEY, next);
    } catch {
      // see loadSize
    }
  }

  const readinessLabel = deviceHubControl
    ? td(`deviceHub.readiness.${deviceReadiness}`)
    : externalControl
      ? td('external.badge')
      : t(`readiness.${mediaReadiness}`);

  const statusStrip = (
    <div className="aw-status-strip" aria-label={t('status.label')}>
      <span
        className={
          'aw-chip ' +
          (leaseAway ? 'aw-chip-warning' : ownsWork ? 'aw-chip-success' : 'aw-chip-neutral')
        }
        role="status"
        aria-label={t('status.owner')}
      >
        {enforced
          ? leaseHeld
            ? t(leaseAway ? 'lease.chip.away' : 'lease.chip.held')
            : lease.phase === 'idle' || lease.phase === 'checking' || lease.phase === 'acquiring'
              ? t('status.checking')
              : t('lease.chip.standby')
          : workingTab === undefined
            ? t('status.checking')
            : workingTab
              ? t('status.working')
              : t('status.passive')}
      </span>
      {/* #1158 U3: before work starts no device is attached yet; the start page shows the pick instead */}
      {gateDevicesMode && gate === 'open' ? null : (
        <span
          className={
            'aw-chip ' +
            ((deviceHubControl ? deviceReadiness : mediaReadiness) === 'READY'
              ? 'aw-chip-success'
              : 'aw-chip-warning')
          }
        >
          {readinessLabel}
        </span>
      )}
      {statusV1 ? null : (
        <span
          className={
            'aw-chip ' +
            (availability === 'AVAILABLE' && !leaseAway ? 'aw-chip-success' : 'aw-chip-neutral')
          }
        >
          {availability === 'AVAILABLE' ? t('status.available') : t('status.offline')}
        </span>
      )}
      {!externalControl ? (
        <span
          className={
            'aw-chip ' + (dphoneState.phase === 'READY' ? 'aw-chip-success' : 'aw-chip-neutral')
          }
          role="status"
          aria-label={t('status.dphone')}
        >
          {td(phaseLabelKey({ phase: dphoneState.phase, ...dialOutgoing }))}
        </span>
      ) : null}
      {/* #588: in the new shell, sign-out is only in the user menu on the top bar */}
      {onSignOut && !inShellFrame ? (
        <Button size="sm" variant="ghost" onPress={onSignOut}>
          {t('status.signOut')}
        </Button>
      ) : null}
    </div>
  );

  const identity = (
    <div className="aw-identity">
      <span className="aw-tenant">{tenantLabel}</span>
      {snapshot ? <strong>{snapshot.agent.displayName}</strong> : null}
    </div>
  );

  const offerPanel =
    !externalControl &&
    !extensionControl &&
    !inShell &&
    snapshot?.interaction?.state === 'ASSIGNED' ? (
      <article className="aw-panel aw-offer" aria-labelledby="incoming-offer-title">
        <div>
          {ownDial ? null : <p className="aw-step">{t('offer.step')}</p>}
          <h2 id="incoming-offer-title">
            {ownDial ? td('phase.OUTGOING_ACTIVE') : t('offer.title')}
          </h2>
          <strong className="aw-caller">
            {snapshot.interaction.caller ?? t('offer.noNumber')}
          </strong>
        </div>
        {ownDial ? null : (
          <dl className="aw-facts">
            <div>
              <dt>{t('offer.queue')}</dt>
              <dd>{snapshot.interaction.queue?.name ?? t('offer.unknownQueue')}</dd>
            </div>
            <div>
              <dt>{t('offer.authority')}</dt>
              <dd>{t('offer.version', { version: snapshot.interaction.version })}</dd>
            </div>
          </dl>
        )}
        <div className="aw-actions">
          {ownDial && dphoneState.phase !== 'RINGING' ? null : (
            <Button
              variant="primary"
              isDisabled={dphoneState.phase !== 'RINGING'}
              onPress={() => void acceptCall()}
            >
              {td('accept')}
            </Button>
          )}
        </div>
      </article>
    ) : null;

  const controlsPanel =
    !externalControl &&
    !extensionControl &&
    !inShell &&
    (dphoneState.phase === 'ACTIVE' || dphoneState.phase === 'HELD') ? (
      <article className="aw-panel" aria-labelledby="call-controls-title">
        <div>
          <p className="aw-step">{t('controls.step')}</p>
          <h2 id="call-controls-title">{t('controls.title')}</h2>
        </div>
        <div className="aw-actions">
          <Button onPress={toggleMute}>{muted ? td('unmute') : td('mute')}</Button>
          <Button onPress={() => void toggleHold()}>
            {dphoneState.phase === 'HELD' ? td('resume') : td('hold')}
          </Button>
          <Button variant="danger" onPress={() => void hangup()}>
            {td('hangup')}
          </Button>
        </div>
        <div className="aw-dtmf" role="group" aria-label={td('dtmfPad')}>
          {DTMF_KEYS.map((value) => (
            <button
              type="button"
              key={value}
              aria-label={td('dtmf', { value })}
              disabled={dphoneState.phase !== 'ACTIVE'}
              onClick={() => void sendDtmf(value)}
            >
              {value}
            </button>
          ))}
        </div>
      </article>
    ) : null;

  const requiresWrapupV1 = wrapupTarget?.voiceWrapupPolicy === 'VOICE_NOTE_V1';
  const normalizedNote = wrapupNote.replace(/\r\n/g, '\n').trim();
  const noteLength = [...normalizedNote].length;
  const validNote =
    noteLength >= 1 &&
    normalizedNote !== wrapupState.template &&
    noteLength <= 2000 &&
    normalizedNote.search(UNSTORABLE) < 0;
  // AM3 with choices the outcome is the picked (or default) disposition; else the legacy kind buttons
  const choiceReady =
    requiresWrapupV1 && choicesState.status === 'ready' ? choicesState : undefined;
  const wrapupOutcomeKind = choiceReady
    ? effectiveChoice(choiceReady.choices, wrapupDispositionId)?.outcomeKind
    : wrapupDisposition;
  const wrapupOutcomeChosen = choiceReady
    ? choiceForSubmit(choiceReady.choices, wrapupDispositionId) !== null
    : requiresWrapupV1 && (choicesState.status === 'loading' || choicesState.status === 'error')
      ? false
      : Boolean(wrapupDisposition);
  const wrapupV1Supported = snapshot?.capabilities?.voiceWrapupV1 === 1 && !!api?.submitWrapupV1;
  const historyHref = (() => {
    if (!savedWrapup) return;
    const base =
      (import.meta.env.VITE_CONSOLE_URL as string | undefined) ??
      (import.meta.env.DEV ? 'http://localhost:5174' : undefined);
    if (!base) return;
    try {
      const url = new URL('/', base);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
      url.searchParams.set('view', 'agent-history');
      url.searchParams.set('interaction', savedWrapup.interactionId);
      url.searchParams.set(
        'tenant',
        new URL(window.location.href).searchParams.get('tenant') ?? tenantLabel,
      );
      return url.href;
    } catch {
      return;
    }
  })();
  const savedPanel = savedWrapup ? (
    <article className="aw-panel" aria-live="polite">
      <h2 ref={savedTitleRef} tabIndex={-1}>
        {t('wrapup.saved')}
      </h2>
      {wrapupAlreadyCompleted && !savedWrapup.autoClosed ? (
        <p>{t('wrapup.alreadyCompleted')}</p>
      ) : null}
      <p>
        {savedDispositionName(savedWrapup, locale) ??
          (savedWrapup.disposition === 'CUSTOMER_ASSISTED'
            ? t('wrapup.assisted')
            : t('wrapup.followUp'))}
      </p>
      {savedWrapup.autoClosed ? <p>{t('wrapup.autoClosed')}</p> : null}
      <p className="aw-wrapup-note">{savedWrapup.note || t('wrapup.noNote')}</p>
      {completed?.unsavedNote ? (
        <div className="aw-unsaved-note">
          <p>{t('wrapup.unsavedNote')}</p>
          <p className="aw-wrapup-note">{completed.unsavedNote}</p>
          <Button
            size="sm"
            onPress={() => {
              void navigator.clipboard
                ?.writeText(completed.unsavedNote ?? '')
                .then(() => setCopiedNote(completed.unsavedNote))
                .catch(() => undefined);
            }}
          >
            {t(copiedNote === completed.unsavedNote ? 'wrapup.copied' : 'wrapup.copyNote')}
          </Button>
        </div>
      ) : null}
      <time dateTime={savedWrapup.recordedAt}>
        {new Date(savedWrapup.recordedAt).toLocaleString(locale)}
      </time>
      {historyHref ? (
        <a href={historyHref} {...crossAppLinkProps(historyHref, 'console')}>
          {t('wrapup.history')}
        </a>
      ) : null}
    </article>
  ) : null;
  const wrapupForm =
    wrapupTarget?.state === 'WRAPUP' && savedWrapup?.interactionId !== wrapupTarget.id ? (
      <article ref={wrapupFormRef} className="aw-panel" aria-labelledby="wrapup-title">
        <div>
          <p className="aw-step">{t('wrapup.step')}</p>
          <h2 id="wrapup-title" tabIndex={-1}>
            {t('wrapup.title')}
          </h2>
          <p className="aw-copy">{t('wrapup.copy')}</p>
          {wrapupUnknown || wrapupPending ? (
            <p>{t('wrapup.recoveringInteraction', { interactionId: wrapupTarget.id })}</p>
          ) : null}
          {wrapupClosesAt !== undefined ? (
            <WrapupCountdown
              key={wrapupTarget.id}
              closesAt={wrapupClosesAt}
              failed={wrapupUnknown || wrapupError === 'wrapupFailed'}
            />
          ) : null}
        </div>
        {requiresWrapupV1 &&
        (choicesState.status === 'error' || choicesState.status === 'loading') ? (
          choicesState.status === 'loading' && choicesState.previous ? (
            <DispositionPicker
              choices={choicesState.previous}
              selectedId={undefined}
              disabled
              onSelect={setWrapupDispositionId}
              idPrefix="wrapup-disposition"
              notOffered={wrapupError === 'dispositionNotOffered'}
            />
          ) : (
            <DispositionPlaceholder state={choicesState} onRetry={reloadChoices} />
          )
        ) : requiresWrapupV1 && choicesState.status === 'ready' ? (
          <DispositionPicker
            choices={choicesState.choices}
            selectedId={wrapupDispositionId}
            disabled={wrapupPending || wrapupUnknown}
            onSelect={(id) => {
              setWrapupDispositionId(id);
              if (wrapupError === 'dispositionNotOffered') setWrapupError(undefined);
            }}
            firstRef={dispositionFirst}
            idPrefix="wrapup-disposition"
            notOffered={wrapupError === 'dispositionNotOffered'}
          />
        ) : (
          <div className="aw-segmented" role="group" aria-label={t('wrapup.choose')}>
            <button
              type="button"
              aria-pressed={wrapupDisposition === 'CUSTOMER_ASSISTED'}
              disabled={wrapupPending || wrapupUnknown}
              onClick={() => setWrapupDisposition('CUSTOMER_ASSISTED')}
            >
              {t('wrapup.assisted')}
            </button>
            <button
              type="button"
              aria-pressed={wrapupDisposition === 'FOLLOW_UP_REQUIRED'}
              disabled={wrapupPending || wrapupUnknown}
              onClick={() => setWrapupDisposition('FOLLOW_UP_REQUIRED')}
            >
              {t('wrapup.followUp')}
            </button>
          </div>
        )}
        {wrapupOutcomeKind === 'FOLLOW_UP_REQUIRED' &&
        api?.openCase &&
        caseDrafts.get(wrapupTarget.id).phase !== 'created' ? (
          <div className="aw-case-banner" data-tone="brand" role="status">
            <p>{t('case.wrapupHint')}</p>
            <Button size="sm" variant="secondary" onPress={openCaseTab}>
              {t('case.goToCase')}
            </Button>
          </div>
        ) : null}
        {requiresWrapupV1 ? (
          <>
            <label htmlFor="wrapup-note">{t('wrapup.note')}</label>
            <textarea
              rows={4}
              id="wrapup-note"
              value={wrapupNote}
              disabled={wrapupUnknown || !wrapupV1Supported}
              // disabling it while it is saved would drop the focus
              readOnly={wrapupPending}
              aria-describedby="wrapup-note-help"
              onChange={(event) => setWrapupNote(event.target.value)}
            />
            <p id="wrapup-note-help">{t('wrapup.noteCount', { count: noteLength })}</p>
            {!validNote ? (
              <p>
                {wrapupState.template && normalizedNote === wrapupState.template
                  ? t('wrapup.templateUnfilled')
                  : t('wrapup.noteRequired')}
              </p>
            ) : null}
            {!wrapupV1Supported ? <p role="alert">{t('wrapup.upgradeRequired')}</p> : null}
          </>
        ) : null}
        <Button
          variant="primary"
          isDisabled={
            !wrapupOutcomeChosen ||
            !sessionReady ||
            wrapupPending ||
            (requiresWrapupV1 && (!wrapupV1Supported || !validNote))
          }
          onPress={() => void submitWrapup()}
        >
          {t('wrapup.submit')}
        </Button>
        {wrapupPending && !wrapupState.reconciling ? (
          <p role="status">{t('wrapup.pending')}</p>
        ) : null}
        {wrapupState.reconciling ? <p role="status">{t('wrapup.reconciling')}</p> : null}
        {wrapupUnknown ? <p role="status">{t('wrapup.unknown')}</p> : null}
        {wrapupUnknown && api?.wrapupResult && api.wrapupCommand ? (
          <Button isDisabled={wrapupPending} onPress={() => void checkWrapupResult()}>
            {t('wrapup.checkResult')}
          </Button>
        ) : null}
        {wrapupError && wrapupError !== 'dispositionNotOffered' ? (
          <p role="alert" className="aw-error">
            {t(wrapupError)}
          </p>
        ) : null}
      </article>
    ) : null;
  const wrapupPanel = (
    <>
      {savedPanel}
      {wrapupForm}
    </>
  );

  // #1158 U3: the softphone panel of the v3 shell (dialog, or the work panel's readiness tab during work)
  const softphonePanel = (
    <DeviceHubPanel
      api={api?.voiceDevices}
      leaseId={lease.phase === 'held' ? lease.lease.leaseId : undefined}
      enabled={Boolean(sessionReady && ownsWork)}
      interaction={snapshot?.interaction}
      revision={deviceRevision}
      mobileSetup={mobileSetup}
      explainSwitch
      bare
    />
  );
  const externalPhonePanel = deviceHubControl ? (
    <DeviceHubPanel
      api={api?.voiceDevices}
      leaseId={lease.phase === 'held' ? lease.lease.leaseId : undefined}
      enabled={Boolean(sessionReady && ownsWork)}
      interaction={snapshot?.interaction}
      revision={deviceRevision}
      onReadiness={setDeviceReadiness}
      mobileSetup={mobileSetup}
      explainSwitch={v3 || embedded}
      compact={embedded}
    />
  ) : (
    <ExternalPhoneControlPanel enabled={Boolean(sessionReady && ownsWork && !signOutLosesWork)} />
  );

  const mediaPanel = (
    <article className="aw-panel">
      <div className="aw-panel-heading">
        <div>
          <p className="aw-step">{t('media.step')}</p>
          <h2>{extensionControl ? td('chrome.title') : t('media.title')}</h2>
        </div>
        <span
          className={'aw-readiness aw-readiness-' + mediaReadiness.toLowerCase()}
          role="status"
          aria-label={t('media.indicator')}
        >
          {readinessLabel}
        </span>
      </div>
      <p className="aw-copy">{extensionControl ? td('chrome.description') : t('media.copy')}</p>
      {!extensionControl ? (
        <div className="aw-device">
          <div className="aw-device-icon" aria-hidden="true">
            {t('media.device')}
          </div>
          <div>
            <strong>{t('media.mic')}</strong>
            <span>{t('media.micHint')}</span>
          </div>
        </div>
      ) : null}
      {mediaError ? (
        <p className="aw-error" role="alert">
          {t(mediaError)}
        </p>
      ) : null}
      <Button
        isDisabled={
          !ownsWork ||
          mediaReadiness === 'CHECKING' ||
          (extensionControl &&
            (signOutLosesWork ||
              Boolean(disconnectedPhoneLease) ||
              dphoneState.phase !== 'OFFLINE'))
        }
        onPress={() => void checkMediaReadiness()}
      >
        {mediaReadiness === 'CHECKING'
          ? t('media.checking')
          : extensionControl
            ? td('chrome.connect')
            : t('media.check')}
      </Button>
    </article>
  );

  const availabilityPanel = (
    <article className="aw-panel">
      <div className="aw-panel-heading">
        <div>
          {embedded && deviceHubControl ? null : (
            <p className="aw-step">{t('availability.step')}</p>
          )}
          <h2>{t('availability.title')}</h2>
        </div>
        <span className={'aw-dot aw-dot-' + availability.toLowerCase()} aria-hidden="true" />
      </div>
      <div className="aw-availability" aria-live="polite">
        <strong>
          {availability === 'AVAILABLE' ? t('availability.ready') : t('availability.notReady')}
        </strong>
        <span>
          {availability === 'AVAILABLE'
            ? t('availability.readyHint')
            : extensionControl
              ? td('chrome.availabilityHint')
              : deviceHubControl
                ? td(
                    phoneReadyForWork
                      ? 'deviceHub.availabilityReadyHint'
                      : 'deviceHub.availabilityHint',
                  )
                : t('availability.notReadyHint')}
        </span>
      </div>
      <Button
        variant="primary"
        isDisabled={
          availabilityPending || !ownsWork || !phoneReadyForWork || availability === 'AVAILABLE'
        }
        onPress={becomeAvailable}
      >
        {t(availabilityPending ? 'availability.pending' : 'availability.open')}
      </Button>
      {availabilityError ? (
        <p className="aw-warning" role="status">
          {t(availabilityError)}
        </p>
      ) : null}
    </article>
  );

  const leaseProps = {
    state: lease.phase === 'disabled' ? ({ phase: 'idle' } as const) : lease,
    onAcquire: () => {
      leaderElection.claim();
      setWorkingTab(true);
      void leaseClient.current?.acquire();
    },
    onTakeover: () => {
      if (lapsedWrapupCount > 0) setMovedWrapups(lapsedWrapupCount);
      leaderElection.claim();
      setWorkingTab(true);
      void leaseClient.current?.takeover();
    },
    onRefresh: () => void leaseClient.current?.refresh(),
  };
  const alerts = (
    <>
      {leaseHeld && movedWrapups > 0 ? (
        <p className="aw-note aw-moved-wrapups" role="status">
          {t('lease.movedWrapups', { count: movedWrapups })}
        </p>
      ) : null}
      {sessionReady && enforced && !leaseHeld && workInHand && lapsedWrapupsHolder ? (
        // work is in hand here: the move panel sits above the wrap-up instead of covering it
        <WorkSessionPanel {...leaseProps} inline />
      ) : null}
      {enforced && !leaseHeld && workInHand && !lapsedWrapupsHolder ? (
        <p className="aw-warning" role="alert">
          {t('lease.inHand')}
        </p>
      ) : null}

      {governanceAlert ? (
        <section
          className={'aw-governance aw-governance-' + governanceAlert.state.toLowerCase()}
          role="alert"
        >
          <div>
            <strong>
              {governanceAlert.state === 'READY' ? t('governance.ready') : t('governance.required')}
            </strong>
            <p>{t(`governance.alerts.${governanceAlert.messageKey}`)}</p>
          </div>
          {governanceAlert.state !== 'READY' ? (
            <Button onPress={() => setLiveRetry((value) => value + 1)}>
              {t('governance.retry')}
            </Button>
          ) : null}
        </section>
      ) : null}
    </>
  );

  const recoveryPanel =
    sessionReady && recoveryRevision !== undefined && !acceptingSession ? (
      <article className="aw-panel" role="status">
        <p>{t('wrapup.reconciling')}</p>
        <Button onPress={() => setNetworkRevision((revision) => revision + 1)}>
          {t('recovery.retry')}
        </Button>
      </article>
    ) : null;

  const snapshotWarning = snapshotError ? (
    <p className="aw-warning" role="status">
      {t(snapshotError)}
    </p>
  ) : null;

  const dphoneWarning = dphoneError ? (
    <p className="aw-warning" role="alert">
      {t(dphoneError)}
    </p>
  ) : null;

  const authorityPanel = (
    <article className="aw-panel">
      <p className="aw-step">{t('authority.step')}</p>
      <h2>{t('authority.title')}</h2>
      <dl className="aw-facts">
        <div>
          <dt>{t('authority.interaction')}</dt>
          <dd>
            {snapshot?.interaction?.state
              ? ownDial?.state === 'ASSIGNED'
                ? td(dialStageKey)
                : t(`layout.state.${snapshot.interaction.state}`)
              : t('authority.noWork')}
          </dd>
        </div>
        <div>
          <dt>
            {externalControl || extensionControl ? td('external.mediaLabel') : t('authority.media')}
          </dt>
          <dd>{readinessLabel}</dd>
        </div>
        <div>
          <dt>{t('authority.presence')}</dt>
          <dd>
            {snapshot ? agentStateLabel(snapshot.agent.state) : t(`agentState.${availability}`)}
          </dd>
        </div>
      </dl>
      <p className="aw-note">{t('authority.note')}</p>
    </article>
  );

  // old chrome when the flag is off — exactly the old page structure
  const content = (
    <>
      <div className="aw-page-heading">
        <div>
          <p className="aw-eyebrow">{t('heading.eyebrow')}</p>
          <h1>{t('heading.title')}</h1>
          <p>
            {externalControl
              ? td('external.description')
              : extensionControl
                ? td('chrome.description')
                : t('heading.lede')}
          </p>
        </div>
        <span className="aw-phase-badge">{t('heading.phase')}</span>
      </div>

      {alerts}

      <section className="aw-grid" aria-label={t('grid')}>
        {recoveryPanel}
        {offerPanel}
        {controlsPanel}

        {wrapupPanel}

        {snapshotWarning}

        {dphoneWarning}

        {externalControl ? externalPhonePanel : mediaPanel}

        {!externalControl || deviceHubControl ? availabilityPanel : null}

        {authorityPanel}
      </section>
    </>
  );

  // V3: Agent Workspace layout per mockups/d-contact-agent-workspace-v3.html with real data only
  // work list · current work (call bar + Customer 360/Voice) · summary/details/events/readiness panel · right tool bar
  // the call control buttons stay on the floating dphone as before (owner choice 20 Nov 2026) and parts without a backend
  // (AI assistant, Apps, multi-Channel, Transfer) get no placeholder (E1 item E)
  const chatCallSlot = useContext(WorkspaceChatCallSlot);
  const current = snapshot?.interaction ?? undefined;
  const recordingControl = useRecordingControl({
    interactionId: current?.id,
    recording: current?.recording,
    onChange: api?.setRecordingPaused,
    reread: () => void refreshSnapshot(),
  });
  const callTransfers = snapshot?.capabilities?.callTransferV1 === 1 ? api?.transfers : undefined;
  const callTransfer = useCallTransfer({
    call: current,
    api: callTransfers,
    reread: () => void refreshSnapshot(),
  });
  // the customer no longer hears the Agent while the call is on its way
  const callState =
    current &&
    (callTransfer.consult && callTransfer.consult.status !== 'COMPLETING'
      ? t('transfer.consult.bar')
      : callTransfer.moving
        ? t('transfer.barMoving')
        : current.clickToCall && current.state === 'ASSIGNED'
          ? td(dialStageKey)
          : t(`layout.state.${current.state}`));
  // nothing to pause while the call is taken off this Agent
  const recordingBar =
    recordingControl && !callTransfer.moving ? <RecordingBar {...recordingControl} /> : null;
  const callSeconds =
    current?.answeredAt !== null && current?.answeredAt !== undefined
      ? Math.max(
          0,
          Math.floor(
            ((current.endedAt ? Date.parse(current.endedAt) : now) -
              Date.parse(current.answeredAt)) /
              1_000,
          ),
        )
      : undefined;
  const callDuration = callSeconds === undefined ? undefined : formatDuration(callSeconds);
  const clock = (iso: string) =>
    new Date(iso).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  const timeline = current
    ? [
        current.state === 'ASSIGNED' && current.offerExpiresAt && !current.clickToCall
          ? {
              key: 'offered',
              at: current.offerExpiresAt,
              text: t('layout.event.offered', { time: clock(current.offerExpiresAt) }),
            }
          : undefined,
        current.answeredAt
          ? { key: 'answered', at: current.answeredAt, text: t('layout.event.answered') }
          : undefined,
        current.endedAt
          ? { key: 'ended', at: current.endedAt, text: t('layout.event.ended') }
          : undefined,
      ].filter((event) => event !== undefined)
    : [];
  const caller = current ? (current.caller ?? t('offer.noNumber')) : undefined;
  const queueName = current?.clickToCall
    ? undefined
    : (current?.queue?.name ?? t('offer.unknownQueue'));
  const customerAvailable = Boolean(api?.customer && snapshot?.capabilities?.workCustomerV1 === 1);
  const activeMainTab: MainTab = customerAvailable ? mainTab : 'voice';
  const viewingRecent = selection === 'recent' && Boolean(savedWrapup);
  const dispositionLabel = (disposition: string) =>
    disposition === 'CUSTOMER_ASSISTED' ? t('wrapup.assisted') : t('wrapup.followUp');
  const showInspector = (tab: InspectorTab) => {
    setInspectorTab(tab);
    setInspectorOpen(true);
  };
  const controlHint = deviceHubControl
    ? td('deviceHub.callControls')
    : externalControl
      ? td('external.serverWork')
      : t('layout.inDphone');

  // #1061 dialing needs a Ready Agent who holds the work session and has nothing else in hand
  const canDialCallback = Boolean(
    ownsWork && snapshot?.agent.state === 'AVAILABLE' && !current && chatRooms + chatOffers === 0,
  );

  const menuPages: Record<MenuPage, ReactNode> = {
    callbacks: callbacksApi ? (
      <CallbackList
        items={callbacks.items}
        status={callbacks.status}
        now={now}
        locale={locale}
        busyId={callbackBusy}
        canDial={canDialCallback}
        dialHint={canDialCallback ? undefined : t('callback.error.notReady')}
        onRetry={() => void refreshCallbacks()}
        onDial={(item) => void dialCallback(item)}
        onReschedule={rescheduleCallback}
        onCancel={cancelCallback}
      />
    ) : null,
    preview: previewApi ? (
      <PreviewPanel
        api={previewApi}
        locale={locale}
        canDial={canDialCallback}
        dialHint={canDialCallback ? undefined : t('preview.error.notReady')}
        onDialing={() => {
          // the D-Phone call that rings next is this record's call and is answered for the Agent
          callbackAutoAnswerUntil.current = Date.now() + 25_000;
          void refreshSnapshot();
        }}
      />
    ) : null,
    shifts: shiftsApi ? (
      <>
        <MyShifts
          items={shifts.items}
          status={shifts.status}
          now={now}
          locale={locale}
          onRetry={() => void refreshShifts()}
        />
        {/* #1080 time off under the shifts: an approval marks the shifts it covers */}
        <TimeOffPanel api={shiftsApi} locale={locale} onChanged={() => void refreshShifts()} />
        <MyAdherence api={shiftsApi} locale={locale} />
      </>
    ) : null,
  };
  const menuPageLabel: Record<MenuPage, string> = {
    callbacks: t('layout.list.callbacksTab'),
    preview: t('layout.list.previewTab'),
    shifts: t('layout.list.shiftsTab'),
  };
  const v3Page = routePage && menuPages[routePage] ? routePage : undefined;

  const workList = (
    <section
      className="aw-v3-list"
      aria-labelledby="aw-work-title"
      style={
        {
          '--aw-pane-width': `${listWidth.value}px`,
          '--aw-pane-min': `${listWidth.min}px`,
        } as CSSProperties
      }
    >
      <h2
        id="aw-work-title"
        className="aw-v3-pane-title"
        tabIndex={v3Page ? -1 : undefined}
        // #1187 U7: names the page of the menu, so it takes the focus when the page opens
        data-page-heading={v3Page ? '' : undefined}
      >
        {v3Page ? menuPageLabel[v3Page] : t('layout.work')}
      </h2>
      {v3Page ? (
        <div className="aw-v3-list-panel">{menuPages[v3Page]}</div>
      ) : (
        <Tabs
          className="aw-v3-tabs aw-v3-list-tabs"
          selectedKey={listTab}
          onSelectionChange={(key) => setListTab(key as ListTab)}
        >
          <TabList aria-label={t('layout.list.label')}>
            <Tab id="open">
              {t('layout.list.open', {
                count: (current || snapshot?.consult ? 1 : 0) + chatRooms,
              })}
            </Tab>
            <Tab id="closed">
              {t('layout.list.closed', {
                count: (savedWrapup ? 1 : 0) + (chatState?.closed.length ?? 0),
              })}
            </Tab>
            {callbacksApi && !v3 ? (
              <Tab id="callbacks">
                <span className="aw-callback-tab">
                  {t('layout.list.callbacksTab')}
                  {callbacksDue > 0 ? (
                    <>
                      <span className="aw-callback-due-count" aria-hidden="true">
                        {callbacksDue}
                      </span>{' '}
                      <span className="aw-visually-hidden">
                        {t('layout.list.callbacksDue', { count: callbacksDue })}
                      </span>
                    </>
                  ) : null}
                </span>
              </Tab>
            ) : null}
            {previewApi && !v3 ? (
              <Tab id="preview">
                <span className="aw-callback-tab">{t('layout.list.previewTab')}</span>
              </Tab>
            ) : null}
            {shiftsApi && !v3 ? (
              <Tab id="shifts">
                {/* one line, like the callbacks tab: the list pane is narrow */}
                <span className="aw-callback-tab">{t('layout.list.shiftsTab')}</span>
              </Tab>
            ) : null}
          </TabList>
          <TabPanel id="open" className="aw-v3-list-panel">
            {chatState && chatRooms >= chatState.maxChats ? (
              <p className="aw-copy aw-chat-full">
                {t('chat.offer.full', { max: chatState.maxChats })}
              </p>
            ) : null}
            {webchat && chatState && chatRooms > 0 ? (
              <ul className="aw-v3-items" aria-label={t('chat.rooms')}>
                <WebchatRows
                  store={webchat.store}
                  state={chatState}
                  now={now}
                  selectedId={chatInView ? chatState.selectedId : null}
                  onSelect={(interactionId) => {
                    webchat?.store.select(interactionId);
                    setChatFocus((value) => value + 1);
                  }}
                />
              </ul>
            ) : null}
            {/* below the rooms, so an arriving offer never moves a row the Agent may be about to press
              (docs/ui-principles.md item 4) */}
            {webchat && chatState ? (
              <WebchatOffers
                store={webchat.store}
                state={chatState}
                now={now}
                onAccepted={() => {
                  setChatTab('conversation');
                  setChatFocus((value) => value + 1);
                }}
              />
            ) : null}
            {current ? (
              <ul className="aw-v3-items">
                <li className="aw-v3-item">
                  <button
                    type="button"
                    aria-current={!viewingRecent && !chatInView ? 'true' : undefined}
                    onClick={() => {
                      setSelection('current');
                      webchat?.store.select(null);
                    }}
                  >
                    <span className="aw-v3-item-icon">
                      <PaneIcon name="phone" />
                    </span>
                    <span className="aw-v3-item-copy">
                      <span className="aw-work-row">
                        <strong>{caller}</strong>
                        {callDuration ? <span className="aw-work-time">{callDuration}</span> : null}
                      </span>
                      <span className="aw-work-meta">
                        {current.callback ? t(`layout.callbackState.${current.state}`) : callState}
                        {queueName ? ` · ${queueName}` : null}
                      </span>
                      <span className="aw-channel">
                        {current.callback ? t('layout.channelCallback') : t('layout.channelVoice')}
                      </span>
                    </span>
                  </button>
                </li>
              </ul>
            ) : snapshot?.consult ? (
              <ul className="aw-v3-items">
                <li className="aw-v3-item">
                  <button
                    type="button"
                    aria-current={!viewingRecent && !chatInView ? 'true' : undefined}
                    onClick={() => {
                      setSelection('current');
                      webchat?.store.select(null);
                    }}
                  >
                    <span className="aw-v3-item-icon">
                      <PaneIcon name="phone" />
                    </span>
                    <span className="aw-v3-item-copy">
                      <strong>{snapshot.consult.agentName ?? t('transfer.unknownAgent')}</strong>
                      <span className="aw-work-meta">{t('transfer.consult.title')}</span>
                      <span className="aw-channel">{t('layout.channelVoice')}</span>
                    </span>
                  </button>
                </li>
              </ul>
            ) : chatRooms + chatOffers > 0 ? null : (
              <div className="aw-empty">
                <strong>{t('layout.workEmpty')}</strong>
                <span>{externalControl ? td('external.workHint') : t('layout.workEmptyHint')}</span>
              </div>
            )}
          </TabPanel>
          <TabPanel id="closed" className="aw-v3-list-panel">
            {chatState?.closed.length ? (
              <ul className="aw-v3-items">
                <WebchatClosedRows
                  state={chatState}
                  selectedId={chatClosed ? chatState.selectedId : null}
                  onSelect={(interactionId) => {
                    webchat?.store.select(interactionId);
                    showInspector('wrapup');
                  }}
                />
              </ul>
            ) : null}
            {savedWrapup ? (
              <ul className="aw-v3-items">
                <li className="aw-v3-item">
                  <button
                    type="button"
                    aria-current={viewingRecent && !chatInView ? 'true' : undefined}
                    onClick={() => {
                      setSelection('recent');
                      webchat?.store.select(null);
                      showInspector('wrapup');
                    }}
                  >
                    <span className="aw-v3-item-icon">
                      <PaneIcon name="phone" />
                    </span>
                    <span className="aw-v3-item-copy">
                      <strong>{dispositionLabel(savedWrapup.disposition)}</strong>
                      <span className="aw-work-meta">
                        {t('layout.list.closedMeta', {
                          time: new Date(savedWrapup.recordedAt).toLocaleTimeString(locale, {
                            hour: '2-digit',
                            minute: '2-digit',
                          }),
                        })}
                      </span>
                      <span className="aw-channel">{t('layout.channelVoice')}</span>
                    </span>
                  </button>
                </li>
              </ul>
            ) : chatState?.closed.length ? null : (
              <p className="aw-copy">{t('layout.list.closedEmpty')}</p>
            )}
          </TabPanel>
          {callbacksApi ? (
            <TabPanel id="callbacks" className="aw-v3-list-panel">
              {menuPages.callbacks}
            </TabPanel>
          ) : null}
          {previewApi ? (
            <TabPanel id="preview" className="aw-v3-list-panel">
              {menuPages.preview}
            </TabPanel>
          ) : null}
          {shiftsApi ? (
            <TabPanel id="shifts" className="aw-v3-list-panel">
              {menuPages.shifts}
            </TabPanel>
          ) : null}
        </Tabs>
      )}
    </section>
  );

  // #1158 U2 (v3): the status choice lives at the bottom of the menu on every page
  const inStatusSlot = (node: ReactNode) =>
    shellSlots.status ? createPortal(node, shellSlots.status) : node;
  // #1158 U2 (v3): the device test is part of the softphone corner of the menu instead of floating over it
  const inSoftphoneSlot = (node: ReactNode) =>
    shellSlots.softphone ? createPortal(node, shellSlots.softphone) : node;

  // #1158 U2 (v3): the menu lists the pages this agent has; due callbacks show as a count
  const { setWorkPages } = shellSlots;
  const workPages = v3
    ? (['callbacks', 'preview', 'shifts'] as const)
        .filter((page) => menuPages[page] !== null)
        .map((page) => ({
          id: page,
          label: menuPageLabel[page],
          ...(page === 'callbacks' && callbacksDue > 0
            ? {
                count: callbacksDue,
                countLabel: t('layout.list.callbacksDue', { count: callbacksDue }),
              }
            : {}),
        }))
    : [];
  const workPagesLatest = useRef(workPages);
  workPagesLatest.current = workPages;
  // the key only says when to publish again; the pages themselves are read as they are
  const workPagesKey = JSON.stringify(workPages);
  useEffect(() => {
    if (workPagesLatest.current.length === 0) return;
    setWorkPages(workPagesLatest.current);
    return () => setWorkPages([]);
  }, [workPagesKey, setWorkPages]);

  const callFacts = current ? (
    <section className="aw-v3-section" aria-labelledby="aw-call-facts">
      <h3 id="aw-call-facts" className="aw-detail-title">
        {t('layout.main.callFacts')}
      </h3>
      <dl className="aw-v3-facts">
        <div>
          <dt>{t('layout.main.direction')}</dt>
          <dd>{t(`layout.direction.${current.direction}`)}</dd>
        </div>
        {queueName ? (
          <div>
            <dt>{t('layout.main.queue')}</dt>
            <dd>{queueName}</dd>
          </div>
        ) : null}
        <div>
          <dt>{t('layout.main.state')}</dt>
          <dd>{callState}</dd>
        </div>
        <div>
          <dt>{t('layout.main.channel')}</dt>
          <dd>{t('layout.channelVoice')}</dd>
        </div>
        <div className="aw-v3-facts-wide">
          <dt>{t('layout.main.interaction')}</dt>
          <dd className="aw-v3-mono">{current.id}</dd>
        </div>
      </dl>
      {!externalControl ? <p className="aw-copy">{t('layout.main.controlsHint')}</p> : null}
    </section>
  ) : null;

  // #956 a case can be opened only during the call or wrap-up, and when the API supports it
  // if the open-case command has an unknown result and the work outcome was saved, keep the tab so the same command can be resent
  // (the server returns the original result from the receipt if it was committed, or WORK_NOT_ACTIVE if it never was)
  const unresolvedCaseWork =
    savedWrapup && caseDrafts.get(savedWrapup.interactionId).phase === 'unknown'
      ? { id: savedWrapup.interactionId }
      : undefined;
  const activeCaseWork: { id: string } | undefined = chatRoom
    ? // #1044 a chat is passed on by opening a case; there is no transfer in round one
      { id: chatRoom.chat.interactionId }
    : chatInView
      ? undefined
      : current && ['ACTIVE', 'WRAPUP'].includes(current.state)
        ? current
        : undefined;
  const caseWork: { id: string } | undefined = api?.openCase
    ? (activeCaseWork ?? unresolvedCaseWork)
    : undefined;
  // #1061 a callback is scheduled from the work in hand (call or chat), like a case
  const callbackWork: { id: string } | undefined = callbacksApi ? activeCaseWork : undefined;
  function openCaseTab() {
    setInspectorOpen(true);
    setInspectorTab('case');
    setCaseFocus((value) => value + 1);
  }
  function pickCustomerForCase() {
    setMainTab('customer');
    setChatTab('customer');
    requestAnimationFrame(() => document.getElementById(WORK_CUSTOMER_QUERY_ID)?.focus());
  }
  function caseConsoleHref(caseId: string) {
    const base =
      (import.meta.env.VITE_CONSOLE_URL as string | undefined) ??
      (import.meta.env.DEV ? 'http://localhost:5174' : undefined);
    if (!base) return;
    try {
      const url = new URL('/', base);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
      url.searchParams.set('view', 'team-cases');
      url.searchParams.set('case', caseId);
      url.searchParams.set(
        'tenant',
        new URL(window.location.href).searchParams.get('tenant') ?? tenantLabel,
      );
      return url.href;
    } catch {
      return;
    }
  }

  const chatCustomerLinked =
    Boolean(chatRoom) &&
    workCustomer?.workId === chatRoom?.chat.interactionId &&
    Boolean(workCustomer?.customer);
  const chatView =
    webchat && chatState && chatRoom ? (
      <WebchatRoomView
        store={webchat.store}
        room={chatRoom}
        now={now}
        online={chatState.online && sessionReady}
        agentName={snapshot?.agent.displayName ?? ''}
        tab={chatTab}
        onTabChange={setChatTab}
        customerLinked={chatCustomerLinked}
        focusToken={chatFocus}
        onGoWrapup={() => {
          showInspector('wrapup');
          setChatWrapupFocus((value) => value + 1);
        }}
        actions={
          caseWork ? (
            <Button size="sm" variant="secondary" onPress={openCaseTab}>
              {t('case.open')}
            </Button>
          ) : undefined
        }
        customerPanel={
          customerAvailable && api?.customer ? (
            customerLease.current ? (
              <WorkCustomerPanel
                key={`${identityKey}:${chatRoom.chat.interactionId}`}
                api={api.customer}
                workId={chatRoom.chat.interactionId}
                leaseId={customerLease.current}
                invalidationRevision={customerInvalidation}
                identityKey={identityKey ?? 'unknown'}
                sessionReady={sessionReady}
                onCustomerChange={(customer) =>
                  setWorkCustomer({ workId: chatRoom.chat.interactionId, customer })
                }
              />
            ) : (
              <p className="aw-copy">{t('chat.customerPending')}</p>
            )
          ) : undefined
        }
      />
    ) : chatClosed ? (
      <div className="aw-v3-view">
        <div className="aw-v3-context">
          <strong className="aw-call-caller">
            {t('chat.savedView.title', {
              visitor:
                chatClosed.channel === 'LINE'
                  ? chatClosed.visitorLabel
                  : t('chat.visitor', { code: chatClosed.visitorLabel }),
            })}
          </strong>
          <span className="aw-v3-context-meta">{chatClosed.interactionId}</span>
        </div>
        <div className="aw-v3-body">
          <p className="aw-copy">{t('chat.savedView.hint')}</p>
        </div>
      </div>
    ) : null;

  // #1267 in front of whatever the Agent looks at: the call is with a colleague, and a customer waits
  const consultCall = current ? undefined : snapshot?.consult;
  const consultNotice = (
    <ConsultNotice
      consult={consultCall}
      api={callTransfers}
      reread={() => void refreshSnapshot()}
    />
  );
  const currentView = (
    <div className="aw-v3-view" hidden={viewingRecent || chatInView}>
      <div className="aw-v3-context">
        <strong className="aw-call-caller" tabIndex={-1}>
          {caller ?? t(snapshot?.consult ? 'transfer.consult.title' : 'layout.noCurrent')}
        </strong>
        {current ? <span className="aw-v3-context-meta">{current.id}</span> : null}
        {caseWork && activeCaseWork ? (
          <Button size="sm" variant="secondary" onPress={openCaseTab}>
            {t('case.open')}
          </Button>
        ) : null}
      </div>
      {current ? (
        <div
          className="aw-v3-phonebar"
          data-state={callTransfer.moving ? 'moving' : current.state.toLowerCase()}
        >
          <span className="aw-v3-phonebar-icon">
            <PaneIcon name="phone" size={20} />
          </span>
          <span className="aw-call-row">
            <strong>{callState}</strong>
            <span className="aw-channel">{t('layout.channelVoice')}</span>
          </span>
          <span className="aw-call-meta">
            {[t(`layout.direction.${current.direction}`), queueName, controlHint]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {callDuration ? (
            <span className="aw-call-duration" role="timer">
              {t('layout.duration', { duration: callDuration })}
            </span>
          ) : null}
          <TransferButton state={callTransfer} />
        </div>
      ) : null}
      {viewingRecent || chatInView ? null : recordingBar}
      <TransferNotice state={callTransfer} call={current} now={now} />
      {viewingRecent || chatInView ? null : consultNotice}
      <TransferPanel state={callTransfer} />
      <FlowData items={current?.flowData} />
      {current ? (
        <Tabs
          className="aw-v3-tabs aw-v3-main-tabs"
          selectedKey={activeMainTab}
          onSelectionChange={(key) => setMainTab(key as MainTab)}
        >
          <TabList aria-label={t('layout.main.label')}>
            {customerAvailable ? <Tab id="customer">{t('layout.main.customer')}</Tab> : null}
            <Tab id="voice">{t('layout.main.voice')}</Tab>
          </TabList>
          {customerAvailable ? (
            <TabPanel id="customer" className="aw-v3-body" shouldForceMount>
              {api?.customer &&
              ['ACTIVE', 'WRAPUP'].includes(current.state) &&
              customerLease.current ? (
                <WorkCustomerPanel
                  key={`${identityKey}:${current.id}`}
                  api={api.customer}
                  workId={current.id}
                  leaseId={customerLease.current!}
                  invalidationRevision={customerInvalidation}
                  identityKey={identityKey ?? 'unknown'}
                  sessionReady={sessionReady}
                  onCustomerChange={(customer) => setWorkCustomer({ workId: current.id, customer })}
                />
              ) : (
                <p className="aw-copy">{t('layout.main.customerPending')}</p>
              )}
            </TabPanel>
          ) : null}
          <TabPanel id="voice" className="aw-v3-body">
            {callFacts}
          </TabPanel>
        </Tabs>
      ) : snapshot?.consult ? null : (
        <div className="aw-v3-idle">
          <span className="aw-v3-idle-icon">
            <PaneIcon name="readiness" size={28} />
          </span>
          <strong>{t('layout.noCurrent')}</strong>
          <span>
            {deviceHubControl
              ? td('deviceHub.description')
              : externalControl
                ? td('external.emptyHint')
                : extensionControl
                  ? td('chrome.description')
                  : statusV1
                    ? t(
                        snapshot?.agent.state === 'AVAILABLE'
                          ? webchatEnabled
                            ? 'chat.idle.hint'
                            : 'agentStatus.idleReadyHint'
                          : shellSlots.v3
                            ? 'agentStatus.idleHintV3'
                            : 'agentStatus.idleHint',
                      )
                    : t('layout.noCurrentHint')}
          </span>
          {!statusV1 && (!inspectorOpen || inspectorTab !== 'readiness') ? (
            <Button onPress={() => showInspector('readiness')}>
              {t('layout.inspector.openReadiness')}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );

  const recentView = savedWrapup ? (
    <div className="aw-v3-view" hidden={!viewingRecent || chatInView}>
      <div className="aw-v3-context">
        <strong className="aw-call-caller">{t('layout.recent.title')}</strong>
        <span className="aw-v3-context-meta">{savedWrapup.interactionId}</span>
        <Button size="sm" variant="ghost" onPress={() => setSelection('current')}>
          {t('layout.recent.back')}
        </Button>
      </div>
      <div className="aw-v3-body">
        <p className="aw-copy">{t('layout.recent.hint')}</p>
        {viewingRecent && customerAvailable && api?.customer ? (
          <WorkCustomerPanel
            key={`${identityKey}:completed:${savedWrapup.interactionId}`}
            api={api.customer}
            workId={savedWrapup.interactionId}
            leaseId=""
            identityKey={identityKey ?? 'unknown'}
            sessionReady={sessionReady}
            readOnly
          />
        ) : null}
      </div>
    </div>
  ) : null;

  const mainColumn = (
    <section className="aw-v3-main" aria-labelledby="aw-current-title">
      <h2 id="aw-current-title" className="aw-visually-hidden">
        {t('layout.current')}
      </h2>
      {viewingRecent || chatInView ? recordingBar : null}
      {chatView}
      {viewingRecent || chatInView ? consultNotice : null}
      {currentView}
      {recentView}
    </section>
  );

  const wrapupContent =
    webchat && chatRoom ? (
      <WebchatWrapupPanel
        store={webchat.store}
        room={chatRoom}
        sessionReady={sessionReady}
        customerLinked={chatCustomerLinked}
        focusToken={chatWrapupFocus}
      />
    ) : chatClosed ? (
      <WebchatClosedPanel closed={chatClosed} />
    ) : viewingRecent ? (
      savedPanel
    ) : (
      (wrapupForm ??
      (savedWrapup && (!current || savedWrapup.interactionId === current.id)
        ? savedPanel
        : null) ?? (
        <p className="aw-copy">{current ? t('layout.wrapupEmpty') : t('layout.wrapupNone')}</p>
      ))
    );

  const inspectorTabs: Array<{ id: InspectorTab; icon: PaneIconName }> = [
    { id: 'wrapup', icon: 'notes' },
    ...(caseWork ? [{ id: 'case' as const, icon: 'notes' as const }] : []),
    ...(callbackWork ? [{ id: 'callback' as const, icon: 'phone' as const }] : []),
    { id: 'details', icon: 'details' },
    { id: 'events', icon: 'events' },
    { id: 'readiness', icon: 'readiness' },
  ];

  const inspector = inspectorOpen ? (
    <aside
      ref={inspectorRef}
      className="aw-v3-inspector"
      aria-label={t('layout.inspector.label')}
      style={
        {
          '--aw-pane-width': `${inspectorWidth.value}px`,
          '--aw-pane-min': `${inspectorWidth.min}px`,
        } as CSSProperties
      }
    >
      <div className="aw-v3-inspector-head">
        <h2 className="aw-v3-pane-title">{t('layout.inspector.title')}</h2>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('layout.inspector.close')}
          onPress={() => setInspectorOpen(false)}
        >
          <PaneIcon name="panel" />
        </Button>
      </div>
      <Tabs
        className="aw-v3-tabs aw-v3-inspector-tabs"
        selectedKey={
          (inspectorTab === 'case' && !caseWork) || (inspectorTab === 'callback' && !callbackWork)
            ? 'wrapup'
            : inspectorTab
        }
        onSelectionChange={(key) => setInspectorTab(key as InspectorTab)}
      >
        <TabList aria-label={t('layout.inspector.label')}>
          {inspectorTabs.map((tab) => (
            <Tab key={tab.id} id={tab.id}>
              {t(`layout.inspector.tabs.${tab.id}`)}
              {tab.id === 'wrapup' && wrapupClosesAt !== undefined ? (
                <WrapupTimeBadge closesAt={wrapupClosesAt} />
              ) : null}
            </Tab>
          ))}
        </TabList>
        <TabPanel id="wrapup" className="aw-v3-inspector-body">
          {wrapupContent}
        </TabPanel>
        {caseWork && api ? (
          <TabPanel id="case" className="aw-v3-inspector-body">
            <CasePanel
              api={api}
              workId={caseWork.id}
              customer={workCustomer?.workId === caseWork.id ? workCustomer.customer : undefined}
              workClosed={savedWrapup?.interactionId === caseWork.id}
              self={{
                userId: snapshot?.agent.id ?? '',
                displayName: snapshot?.agent.displayName ?? '',
              }}
              draft={caseDrafts.get(caseWork.id)}
              onDraftChange={(change) => caseDrafts.update(caseWork.id, change)}
              consoleHref={caseConsoleHref}
              onPickCustomer={pickCustomerForCase}
              focusToken={caseFocus}
            />
          </TabPanel>
        ) : null}
        {callbackWork && callbacksApi ? (
          <TabPanel id="callback" className="aw-v3-inspector-body">
            <CallbackSchedulePanel
              key={callbackWork.id}
              api={callbacksApi}
              workId={callbackWork.id}
              customer={
                workCustomer?.workId === callbackWork.id ? workCustomer.customer : undefined
              }
              locale={locale}
              onPickCustomer={pickCustomerForCase}
              onShowList={() => {
                setListTab('callbacks');
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLElement>(
                      v3 ? '#aw-work-title' : '.aw-v3-list-tabs [role="tab"][aria-selected="true"]',
                    )
                    ?.focus(),
                );
              }}
              onScheduled={() => void refreshCallbacks()}
              listRevision={callbacks.items.map((item) => `${item.id}:${item.version}`).join(',')}
            />
          </TabPanel>
        ) : null}
        <TabPanel id="details" className="aw-v3-inspector-body">
          {authorityPanel}
        </TabPanel>
        <TabPanel id="events" className="aw-v3-inspector-body">
          <h3 className="aw-detail-title">{t('layout.timeline')}</h3>
          {timeline.length ? (
            <ol className="aw-timeline">
              {timeline.map((event) => (
                <li key={event.key}>
                  <time dateTime={event.at}>{clock(event.at)}</time>
                  <span className={'aw-timeline-dot aw-timeline-' + event.key} aria-hidden="true" />
                  <span>{event.text}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="aw-copy">{t('layout.timelineEmpty')}</p>
          )}
        </TabPanel>
        <TabPanel id="readiness" className="aw-v3-inspector-body">
          <section className="aw-v3-readiness" aria-labelledby="aw-readiness-title">
            <h3 id="aw-readiness-title" className="aw-visually-hidden">
              {t('layout.readiness')}
            </h3>
            {statusV1 ? (
              // #938 change status in the top-right selector, test devices with the bottom-left button — this tab keeps only system status
              <>
                <dl className="aw-readiness-summary">
                  <div>
                    <dt>{t('status.owner')}</dt>
                    <dd>{ownsWork ? t('lease.chip.held') : t('lease.chip.standby')}</dd>
                  </div>
                  <div>
                    <dt>{t('agentStatus.summary.mic')}</dt>
                    <dd>{readinessLabel}</dd>
                  </div>
                  {/* #1158 U3: with the Device Hub the browser has no phone of its own — the D-Phone row says it */}
                  {deviceHubControl ? null : (
                    <div>
                      <dt>{t('status.dphone')}</dt>
                      <dd>{td(`phase.${dphoneState.phase}`)}</dd>
                    </div>
                  )}
                  <div>
                    <dt>{t('agentStatus.selectorLabel')}</dt>
                    <dd>{agentStateLabel(snapshot?.agent.state ?? 'OFFLINE')}</dd>
                  </div>
                </dl>
                {/* #1158 U3: the softphone row opens this tab during work — the D-Phone panel sits beside the call */}
                {gateDevicesMode ? softphonePanel : null}
              </>
            ) : (
              <>
                {externalControl ? externalPhonePanel : mediaPanel}
                {!externalControl || deviceHubControl ? availabilityPanel : null}
              </>
            )}
          </section>
        </TabPanel>
      </Tabs>
    </aside>
  ) : null;

  // the work panel comes before the tool bar in the DOM in left-to-right reading order; the tool bar is a single Tab stop (roving)
  const utilityRail = (
    <UtilityToolbar
      label={t('layout.utility')}
      items={[
        {
          id: 'panel',
          // the label already says the action (open/close) so aria-expanded is not added, to avoid the screen reader reading it twice
          label: inspectorOpen ? t('layout.inspector.close') : t('layout.inspector.open'),
          icon: <PaneIcon name="panel" size={20} />,
          onPress: () => setInspectorOpen((open) => !open),
        },
        ...inspectorTabs.map((tab) => ({
          id: tab.id,
          label: t(`layout.inspector.tabs.${tab.id}`),
          icon: <PaneIcon name={tab.icon} size={20} />,
          pressed: inspectorOpen && inspectorTab === tab.id,
          onPress: () => showInspector(tab.id),
        })),
      ]}
    />
  );

  const shellContent = (
    <>
      <div className="aw-v3-alerts">
        {alerts}
        {recoveryPanel}
        {snapshotWarning}
        {dphoneWarning}
      </div>
      <div className="aw-v3">
        {workList}
        <PaneSplitter
          label={t('layout.resize.list')}
          hint={t('layout.resize.hint')}
          width={listWidth}
        />
        {mainColumn}
        {inspector ? (
          <PaneSplitter
            label={t('layout.resize.inspector')}
            hint={t('layout.resize.hint')}
            width={inspectorWidth}
            edge="end"
          />
        ) : null}
        {inspector}
        {utilityRail}
      </div>
    </>
  );

  const leasePanelShown = sessionReady && enforced && !leaseHeld && !workInHand;
  // #1158 U3: started work on a D-Phone that is gone now: no calls come until it is back or another is chosen
  const deviceDropped =
    gateDevicesMode &&
    v3 &&
    gate === 'done' &&
    leaseHeld &&
    !snapshot?.interaction &&
    snapshot?.agent.state !== 'OFFLINE' &&
    deviceItems !== undefined &&
    deviceReadiness !== 'READY' &&
    (!attachedDevice || !attachedDevice.online);
  // #1158 U3: on the v3 start page "work is elsewhere" is part of the page, not an overlay over the shell
  const leaseOnGate = v3 && statusV1 && gate === 'open';
  // #1158 U3: after "End work" the lease is free — starting takes it back, nothing to explain
  const leaseElsewhere =
    (lease.phase === 'standby' || lease.phase === 'takingOver') && Boolean(lease.holder);
  // The start page's own button takes a free lease (enterFromGate), so the notice speaks only when it has
  // something to add: work is taken elsewhere (move it here) or the lease cannot be read (check again).
  const gateLeaseNotice =
    leasePanelShown && leaseOnGate && (leaseElsewhere || lease.phase === 'error') ? (
      <WorkSessionPanel {...leaseProps} inline />
    ) : undefined;
  const resumingOwn =
    embedded &&
    resumeGrace &&
    !leaseHeld &&
    !workEnded &&
    (lease.phase === 'idle' ||
      lease.phase === 'checking' ||
      lease.phase === 'acquiring' ||
      (lease.phase === 'standby' &&
        !lease.loss &&
        !lease.rejection &&
        (!lease.holder || lease.holder.leaseId === workSession?.resumableLeaseId?.())));
  // #1340 the embedded page returns early (no `alerts`): work in hand while this place has no lease still needs to say
  // where the lease went and, when the server allows it (wrap-ups only), offer the move
  const embeddedWorkHeld =
    embedded && sessionReady && enforced && !leaseHeld && workInHand && !resumingOwn ? (
      lease.phase === 'error' ||
      ((lease.phase === 'standby' || lease.phase === 'takingOver') && lease.holder) ? (
        <WorkSessionPanel {...leaseProps} inline />
      ) : lease.phase === 'standby' ? (
        <p className="aw-warning" role="alert">
          {t('lease.inHand')}
        </p>
      ) : null
    ) : null;
  // the embedded page has no status selector: this is how an Agent ends work cleanly (Offline + releasing the lease)
  const embeddedEndWork =
    embedded && leaseHeld && !signOutLosesWork && api?.setAgentState ? (
      <div className="aw-actions">
        <Button variant="ghost" isDisabled={endingWork} onPress={() => void endWork()}>
          {t('agentStatus.endWork')}
        </Button>
        {statusError === 'endWork' ? (
          <p className="aw-warning" role="alert">
            {t('agentStatus.endWorkFailed')}
          </p>
        ) : null}
      </div>
    ) : null;
  const resumingNote = (
    <div role="status" className="aw-resuming">
      {resumingOwn ? <p className="aw-note">{t('lease.resuming')}</p> : null}
    </div>
  );
  useEffect(() => {
    if (focusStart === 0 || lease.phase !== 'standby') return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById('lease-start');
      if (target) {
        target.focus();
        setFocusStart(0);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focusStart, lease.phase]);
  const leasePanel =
    leasePanelShown && !leaseOnGate && !resumingOwn ? (
      <WorkSessionPanel
        state={lease}
        onAcquire={() => {
          leaderElection.claim();
          setWorkingTab(true);
          setWorkEnded(false);
          void leaseClient.current?.acquire();
        }}
        onTakeover={leaseProps.onTakeover}
        onRefresh={() => void leaseClient.current?.refresh()}
      />
    ) : null;

  const ringingInChat = dphoneState.phase === 'RINGING';
  const connectedInChat =
    dphoneState.phase === 'CONNECTING' ||
    dphoneState.phase === 'ACTIVE' ||
    dphoneState.phase === 'HELD';
  const canControlInChat = mediaOwner && !externalControl && (connectedInChat || ringingInChat);
  const showCallInChat =
    canControlInChat || current?.state === 'ACTIVE' || current?.state === 'ASSIGNED';
  const chatCallBar =
    chatCallSlot && showCallInChat
      ? createPortal(
          <section className="internal-chat-call-bar" aria-label={t('internalChat.call')}>
            <strong>{callState ?? td(phaseLabelKey({ phase: dphoneState.phase }))}</strong>
            {callDuration && (
              <span role="timer">{t('layout.duration', { duration: callDuration })}</span>
            )}
            {canControlInChat && (
              <div className="aw-actions">
                {ringingInChat && (
                  <Button size="sm" variant="primary" onPress={() => dispatch({ type: 'accept' })}>
                    {td('accept')}
                  </Button>
                )}
                {connectedInChat && !extensionControl && (
                  <>
                    <Button size="sm" onPress={() => dispatch({ type: 'toggleMute' })}>
                      {muted ? td('unmute') : td('mute')}
                    </Button>
                    <Button
                      size="sm"
                      isDisabled={dphoneState.phase === 'CONNECTING'}
                      onPress={() => dispatch({ type: 'toggleHold' })}
                    >
                      {dphoneState.phase === 'HELD' ? td('resume') : td('hold')}
                    </Button>
                  </>
                )}
                {connectedInChat && (
                  <Button size="sm" variant="danger" onPress={() => dispatch({ type: 'hangup' })}>
                    {td('hangup')}
                  </Button>
                )}
              </div>
            )}
            {externalControl && <span>{controlHint}</span>}
            {recordingBar}
            {dphoneError && <span role="alert">{t(dphoneError)}</span>}
          </section>,
          chatCallSlot,
        )
      : null;

  // the ringing call for the popup; a call the Agent dialed is answered for them and is not shown
  // #1267 the call of a colleague before a transfer rings in the same way
  const consulted =
    !snapshot?.interaction && snapshot?.consult?.status === 'RINGING'
      ? {
          id: snapshot.consult.id,
          caller: snapshot.consult.agentName ?? t('transfer.unknownAgent'),
          queue: { name: snapshot.consult.queueName ?? t('offer.unknownQueue') },
        }
      : undefined;
  // #1359: an own dial is not an offer: nothing may cover the work area while only the customer rings
  const offered =
    snapshot?.interaction?.state === 'ASSIGNED' && !ownDial ? snapshot.interaction : consulted;
  const ringingId = ownDial
    ? undefined
    : deviceHubControl
      ? lease.phase === 'held' &&
        !(deviceAccept?.phase === 'applied' && deviceAccept.interactionId === offered?.id)
        ? offered?.id
        : undefined
      : !externalControl &&
          dphoneState.phase === 'RINGING' &&
          !autoAnswering &&
          Date.now() > callbackAutoAnswerUntil.current
        ? dphoneState.interactionId
        : undefined;
  // #1158 an agent who is Ready under the supervisor view must see an offered call
  // once per offer, whatever the phone mode: the user may go back to the supervisor view while it rings
  const offerShown = useRef<string | undefined>(undefined);
  const offerId = offered?.id ?? ringingId;
  useEffect(() => {
    if (!offerId) {
      offerShown.current = undefined;
      return;
    }
    if (!hidden || offerShown.current === offerId) return;
    offerShown.current = offerId;
    onRingingWhileHidden?.();
  }, [hidden, offerId, onRingingWhileHidden]);
  const popupDeviceAccept =
    deviceHubControl && deviceAccept?.interactionId === ringingId ? deviceAccept?.phase : undefined;
  const incoming =
    inShellFrame && incomingPopup && mediaOwner ? (
      <IncomingPopup
        call={
          ringingId
            ? {
                id: ringingId,
                caller: offered?.caller ?? t('offer.noNumber'),
                queue: offered?.queue?.name ?? t('offer.unknownQueue'),
                ...(consulted
                  ? {
                      kind: t('transfer.consult.title'),
                      announcement: t('transfer.consult.incoming', { agent: consulted.caller }),
                    }
                  : {}),
                pending: popupDeviceAccept === 'pending',
                device: gateDevicesMode ? attachedDevice?.label : undefined,
                error:
                  popupDeviceAccept === 'failed'
                    ? t('incomingPopup.acceptFailed')
                    : !deviceHubControl && dphoneError
                      ? t(dphoneError)
                      : undefined,
              }
            : undefined
        }
        chats={(chatState?.offers ?? []).map((offer) => ({
          id: offer.interactionId,
          visitor: visitorName(offer.visitorLabel, offer.channel),
          channel: t(offer.channel === 'LINE' ? 'layout.channelLine' : 'layout.channelWebchat'),
          queue: offer.queueName,
          preview: previewOf(offer.lastMessage, t as never),
          remaining: offer.offerExpiresAt ? Math.max(0, Date.parse(offer.offerExpiresAt) - now) : 0,
        }))}
        onAcceptCall={async () => {
          if (!deviceHubControl) await acceptCall();
          else if (ringingId) await acceptOnDevice(ringingId);
        }}
        onAcceptChat={async (interactionId) => {
          if (!(await webchat?.store.accept(interactionId))) return;
          // the room is in the Workspace, behind the team chat page when that one is open
          if (parseWorkspaceRoute(new URL(window.location.href)).panel === 'chat')
            window.location.hash = '';
          setChatTab('conversation');
          setChatFocus((value) => value + 1);
        }}
      />
    ) : null;

  // #1359: always in the page, so a screen reader hears the text that appears in it
  const unansweredNotice = (
    <div role="status" data-testid="dial-unanswered">
      {unanswered ? (
        <div className="aw-panel">
          <p className="aw-note">
            {td(dialOutcomeKey(unanswered.outcome), {
              number: unanswered.interaction.caller ?? t('offer.noNumber'),
            })}
          </p>
          <Button size="sm" variant="ghost" onPress={() => setUnanswered(undefined)}>
            {td('dial.dismiss')}
          </Button>
        </div>
      ) : null}
    </div>
  );

  // E1.14: embedded dphone — the same components and call-work logic as Workspace but no shell/detached window
  if (embedded && deviceHubControl) {
    // #1340 C1: the audio lives on the attached D-Phone: no in-page phone, only the device, readiness and wrap-up
    // an empty list already says so in the device panel
    const noOnlineDevice =
      ownsWork &&
      !voiceDevices.loadFailed &&
      (deviceItems ?? []).length > 0 &&
      !(deviceItems ?? []).some((item) => item.online);
    const live =
      snapshot?.interaction?.state === 'ASSIGNED' || snapshot?.interaction?.state === 'ACTIVE'
        ? snapshot.interaction
        : undefined;
    return (
      <div className="aw-root aw-embedded" data-phone-control="device-hub" tabIndex={-1}>
        {statusStrip}
        {resumingNote}
        {embeddedWorkHeld}
        {noOnlineDevice && deviceItems !== undefined ? (
          <p className="aw-warning" role="status" data-testid="embed-open-dphone">
            {td('deviceHub.embedOpenApp')}
          </p>
        ) : null}
        {live ? (
          <section
            className="aw-panel aw-embed-call"
            role="status"
            aria-label={td('deviceHub.embedCall')}
            tabIndex={-1}
            data-dial-focus={live.clickToCall ? '' : undefined}
          >
            <p className="aw-step">
              {td(
                live.state !== 'ASSIGNED'
                  ? 'deviceHub.embedActive'
                  : live.clickToCall
                    ? dialStageKey
                    : 'deviceHub.embedRinging',
              )}
            </p>
            <strong className="aw-caller">{live.caller ?? t('offer.noNumber')}</strong>
            {live.clickToCall ? null : <span>{live.queue?.name ?? t('offer.unknownQueue')}</span>}
          </section>
        ) : null}
        {externalPhonePanel}
        {wrapupPanel}
        {snapshotError ? (
          <p className="aw-warning" role="status">
            {t(snapshotError)}
          </p>
        ) : null}
        {availability !== 'AVAILABLE' ? availabilityPanel : null}
        {embeddedEndWork}
        {leasePanel}
      </div>
    );
  }

  if (embedded) {
    return (
      <div className="aw-root aw-embedded" tabIndex={-1}>
        {statusStrip}
        {resumingNote}
        {embeddedWorkHeld}
        {mediaOwner ? (
          <DphoneWidget
            view={view}
            size={dphoneSize}
            onSizeChange={changeSize}
            onCommand={dispatch}
          />
        ) : null}
        {wrapupPanel}
        {dphoneError ? (
          <p className="aw-warning" role="alert">
            {t(dphoneError)}
          </p>
        ) : null}
        {snapshotError ? (
          <p className="aw-warning" role="status">
            {t(snapshotError)}
          </p>
        ) : null}
        {mediaReadiness !== 'READY' ? mediaPanel : null}
        {availability !== 'AVAILABLE' ? availabilityPanel : null}
        <audio ref={remoteAudio} autoPlay className="aw-remote-audio" />
        {embeddedEndWork}
        {leasePanel}
      </div>
    );
  }

  return (
    <div
      className={inShell ? 'aw-root aw-in-shell aw-v3-root' : 'aw-root aw-legacy'}
      data-phone-control={phoneControlMode}
    >
      {chatCallBar}
      {incoming}
      {unansweredNotice}
      {inShell ? (
        <>
          <header className="aw-content-header">
            <div className="aw-shell-heading">
              <h1>{t('heading.title')}</h1>
              <div className="aw-heading-row">
                {identity}
                {inShellFrame ? (
                  <Switch
                    isSelected={incomingPopup}
                    onChange={(on) => {
                      setIncomingPopup(on);
                      writeIncomingPopup(() => localStorage, on);
                    }}
                  >
                    {t('incomingPopup.setting')}
                  </Switch>
                ) : null}
              </div>
            </div>
            <div className="aw-header-status">
              {chatState && gate !== 'open' ? <WebchatCapacity state={chatState} /> : null}
              {inStatusSlot(
                statusV1 && gate === 'done' && snapshot ? (
                  <StatusSelector
                    state={snapshot.agent.state}
                    systemLabel={
                      snapshot.agent.state === 'RESERVED' ||
                      snapshot.agent.state === 'BUSY' ||
                      snapshot.agent.state === 'ACW'
                        ? agentStateLabel(snapshot.agent.state)
                        : undefined
                    }
                    reasonCode={snapshot.agent.reasonCode}
                    since={snapshot.agent.stateSince}
                    reasons={reasons}
                    reasonOptional={reasonOptional}
                    afterWork={snapshot.agent.afterWork ?? { state: 'AVAILABLE' }}
                    changedBy={snapshot.agent.changedBy}
                    systemReason={snapshot.agent.systemReason}
                    pending={statusPending}
                    onChange={(choice) => void changeStatus(choice)}
                    onAfterWork={(afterWork) => void changeAfterWork(afterWork)}
                    onEndWork={v3 && !signOutLosesWork ? () => void endWork() : undefined}
                    endingWork={endingWork}
                  />
                ) : v3 && statusV1 && gate === 'open' ? (
                  // #1158 U3: before the start page is done, other pages say work has not started and lead back
                  <StatusSummary
                    state="OFFLINE"
                    label={t('agentStatus.notStarted')}
                    since={undefined}
                    actionLabel={t('agentStatus.openStart')}
                    noAction={workRoute.view === 'agent' && !workRoute.panel && !workRoute.page}
                    onOpen={() => navigateWorkspaceRoute({ view: 'agent' })}
                  />
                ) : shellSlots.v3 && snapshot ? (
                  // #1158 U2: device hub / external control — availability is set in the readiness panel,
                  // but the bottom of the menu still says where the Agent stands on every page
                  <StatusSummary
                    state={snapshot.agent.state}
                    label={agentStateLabel(snapshot.agent.state)}
                    since={snapshot.agent.stateSince}
                    onOpen={() => {
                      setInspectorTab('readiness');
                      setInspectorOpen(true);
                    }}
                  />
                ) : null,
              )}
              {statusStrip}
            </div>
          </header>
          {statusError ? (
            <p className="aw-warning aw-status-error" role="alert">
              {statusError === 'chatBusy'
                ? `${t('chat.notReadyBlocked')} · ${t('chat.notReadyBlockedHint', { count: chatRooms })}`
                : statusError === 'change'
                  ? t('agentStatus.changeFailed')
                  : statusError === 'endWork'
                    ? t('agentStatus.endWorkFailed')
                    : t(`agentStatus.failure.${statusError}.title`)}
            </p>
          ) : null}
          {statusV1 && gate === 'open' && snapshot ? (
            <StatusGate
              agentName={snapshot.agent.displayName}
              reasons={reasons}
              reasonOptional={reasonOptional}
              initial={gateInitial}
              preparing={prep.preparing}
              steps={prep.steps}
              failure={prep.failure}
              onEnter={(choice) => void enterFromGate(choice)}
              onFallback={() => {
                const reasonCode = fallbackReason(reasons);
                if (reasonCode) void enterFromGate({ state: 'BREAK', reasonCode });
              }}
              devices={
                gateDevicesMode
                  ? {
                      items: deviceItems,
                      loadFailed: voiceDevices.loadFailed,
                      onRetry: () => void voiceDevices.refresh(),
                      selected: chosenDevice,
                      onSelect: setPickedDevice,
                      onAddMobile: mobileSetup ? () => setShowMobileSetup(true) : undefined,
                    }
                  : undefined
              }
              notice={gateLeaseNotice}
              blocked={v3 && enforced && leaseElsewhere}
            />
          ) : (
            <>
              {statusV1 &&
              snapshot?.agent.changedBy === 'SUPERVISOR' &&
              acknowledgedChange !== (snapshot.agent.stateSince ?? null) ? (
                <SupervisorNotice
                  name={snapshot.agent.changedByName}
                  state={snapshot.agent.state}
                  reasonLabel={
                    snapshot.agent.reasonCode
                      ? (reasons.find((reason) => reason.code === snapshot.agent.reasonCode)?.[
                          i18n.language.startsWith('en') ? 'labelEn' : 'labelTh'
                        ] ?? snapshot.agent.reasonCode)
                      : undefined
                  }
                  note={snapshot.agent.changeNote}
                  since={snapshot.agent.stateSince}
                  onAcknowledge={() => {
                    setAcknowledgedChange(snapshot.agent.stateSince ?? null);
                    focusStatusAfterNotice();
                  }}
                />
              ) : null}
              {snapshot?.agent.state === 'BREAK' && snapshot.agent.systemReason ? (
                <SystemNotice
                  reason={snapshot.agent.systemReason}
                  since={snapshot.agent.stateSince}
                  pending={statusPending}
                  onReady={
                    statusV1
                      ? () => void changeStatus({ state: 'AVAILABLE' }).then(focusStatusAfterNotice)
                      : undefined
                  }
                  onOpenReadiness={() => {
                    setInspectorTab('readiness');
                    setInspectorOpen(true);
                  }}
                />
              ) : null}
              {shellContent}
            </>
          )}
        </>
      ) : (
        <>
          <aside className="aw-rail" aria-label={t('legacy.railLabel')}>
            <img className="aw-rail-mark" src="/d-contact-icon-64.png" alt={t('legacy.logoAlt')} />
            <button type="button" aria-label={t('legacy.overview')}>
              01
            </button>
            <button type="button" className="aw-active" aria-label={t('legacy.agentWorkspace')}>
              02
            </button>
            <button type="button" aria-label={t('legacy.supervisor')}>
              03
            </button>
          </aside>
          <aside className="aw-nav">
            <div className="aw-brand">
              <img src="/d-contact-icon-64.png" alt="" />
              {t('legacy.brand')}
            </div>
            <p className="aw-nav-label">{t('legacy.navLabel')}</p>
            <button type="button" className="aw-nav-item aw-active">
              {t('legacy.inbox')}
            </button>
            <button type="button" className="aw-nav-item">
              {t('legacy.history')}
            </button>
            <p className="aw-pilot">{t('legacy.pilot')}</p>
          </aside>
          <section className="aw-workspace">
            <header className="aw-topbar">
              {identity}
              {statusStrip}
            </header>
            <main className="aw-main">{content}</main>
          </section>
        </>
      )}

      {(inShell || extensionControl) && mediaOwner && !externalControl ? (
        detached ? (
          <DphoneDetachedBar view={view} onAttach={attach} />
        ) : (
          <DphoneWidget
            floating
            view={view}
            size={extensionControl && dphoneSize === 'expanded' ? 'compact' : dphoneSize}
            onSizeChange={changeSize}
            onCommand={dispatch}
            onDetach={extensionControl ? undefined : detach}
            basicControls={extensionControl}
          />
        )
      ) : null}

      {inShellFrame && !externalControl && !extensionControl
        ? inSoftphoneSlot(<DeviceTestButton inCall={inCall || dphoneState.phase === 'RINGING'} />)
        : null}

      {gateDevicesMode && inShellFrame
        ? inSoftphoneSlot(
            <SoftphoneRow
              device={gate === 'open' ? chosenDeviceItem : attachedDevice}
              readiness={deviceReadiness}
              notStarted={gate === 'open'}
              onOpen={openSoftphone}
            />,
          )
        : null}
      {deviceDropped
        ? inSoftphoneSlot(
            <div className="aw-device-dropped" role="alert">
              <span>{td('deviceHub.offlineBanner')}</span>
              <Button size="sm" onPress={openSoftphone}>
                {td('deviceHub.pickDevice')}
              </Button>
            </div>,
          )
        : null}
      {gateDevicesMode ? (
        <Dialog
          title={td('deviceHub.panelTitle')}
          isOpen={softphoneOpen}
          onOpenChange={setSoftphoneOpen}
          className="aw-softphone-dialog"
        >
          {softphonePanel}
        </Dialog>
      ) : null}

      <audio ref={remoteAudio} autoPlay className="aw-remote-audio" />

      {leasePanel}

      {gateDevicesMode && mobileSetup ? (
        <MobileSetupDialog
          setup={mobileSetup}
          isOpen={showMobileSetup}
          onOpenChange={setShowMobileSetup}
        />
      ) : null}

      {!enforced && workingTab === false ? (
        <div className="aw-passive-overlay">
          <section className="aw-passive-card" aria-labelledby="passive-title">
            <p className="aw-eyebrow">{t('passive.eyebrow')}</p>
            <h2 id="passive-title">{t('passive.title')}</h2>
            <p>{t('passive.body')}</p>
            <Button variant="primary" onPress={moveWorkHere}>
              {t('passive.move')}
            </Button>
          </section>
        </div>
      ) : null}
    </div>
  );
}
