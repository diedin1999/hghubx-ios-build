import { N_ } from "../i18n";

/**
 * Shared semantic i18n keys for cross-platform LAN Interconnect (Standard Mobile/Desktop + TV)
 * and Play Handoff. Registered with `N_()` so every key stays verified by `check-i18n.mjs`.
 */
export const LAN_KEYS = {
  // Title, device badges & statuses
  title: N_("lan.title"),
  devicePhone: N_("lan.devicePhone"),
  deviceDesktop: N_("lan.deviceDesktop"),
  deviceTv: N_("lan.deviceTv"),
  thisDevice: N_("lan.thisDevice"),
  statusOnline: N_("lan.statusOnline"),
  statusPaired: N_("lan.statusPaired"),
  sectionNearby: N_("lan.sectionNearby"),
  sectionPairedOffline: N_("lan.sectionPairedOffline"),
  legacyTv: N_("lan.legacyTv"),
  statusConnected: N_("lan.statusConnected"),
  connectedTo: N_("lan.connectedTo"),
  waitingConfirmation: N_("lan.waitingConfirmation"),
  receiving: N_("lan.receiving"),
  disconnect: N_("lan.disconnect"),
  peerDisconnected: N_("lan.peerDisconnected"),

  // Device identity & settings
  deviceName: N_("lan.deviceName"),
  editName: N_("lan.editName"),
  save: N_("lan.save"),
  backgroundSyncTitle: N_("lan.backgroundSyncTitle"),
  backgroundSyncHint: N_("lan.backgroundSyncHint"),

  // Discovery & empty state
  refresh: N_("lan.refresh"),
  emptyHint: N_("lan.emptyHint"),
  cannotFindDevice: N_("lan.cannotFindDevice"),
  qrAndManual: N_("lan.qrAndManual"),
  localNetworkRestricted: N_("lan.localNetworkRestricted"),
  apIsolationHint: N_("lan.apIsolationHint"),

  // Pairing & confirmation
  incomingRequestTitle: N_("lan.incomingRequestTitle"),
  verifyCode: N_("lan.verifyCode"),
  verifyCodeHint: N_("lan.verifyCodeHint"),
  rememberDevice: N_("lan.rememberDevice"),
  allow: N_("lan.allow"),
  reject: N_("lan.reject"),
  cancel: N_("lan.cancel"),
  connectRejected: N_("lan.connectRejected"),
  connectTimeout: N_("lan.connectTimeout"),
  unpair: N_("lan.unpair"),
  unpairConfirm: N_("lan.unpairConfirm"),

  // Sources transfer
  sendSources: N_("lan.sendSources"),
  pullSources: N_("lan.pullSources"),
  sendActiveSource: N_("lan.sendActiveSource"),
  sendAllSources: N_("lan.sendAllSources"),
  sendSelectedSources: N_("lan.sendSelectedSources"),
  pullSelectedSources: N_("lan.pullSelectedSources"),
  selectAll: N_("lan.selectAll"),
  deselectAll: N_("lan.deselectAll"),
  statusNew: N_("lan.statusNew"),
  statusUpgrade: N_("lan.statusUpgrade"),
  statusSame: N_("lan.statusSame"),
  statusOlder: N_("lan.statusOlder"),
  statusConflict: N_("lan.statusConflict"),
  overwriteConflicts: N_("lan.overwriteConflicts"),
  sourcesImported: N_("lan.sourcesImported"),
  sourcesSent: N_("lan.sourcesSent"),
  noSourcesAvailable: N_("lan.noSourcesAvailable"),

  // Bidirectional state sync
  syncData: N_("lan.syncData"),
  syncLibrary: N_("lan.syncLibrary"),
  syncContentPrefs: N_("lan.syncContentPrefs"),
  syncSourceOrg: N_("lan.syncSourceOrg"),
  syncPlaybackPrefs: N_("lan.syncPlaybackPrefs"),
  startSync: N_("lan.startSync"),
  syncing: N_("lan.syncing"),
  favoritesUnknownHint: N_("lan.favoritesUnknownHint"),
  loggedInAccountHint: N_("lan.loggedInAccountHint"),
  syncComplete: N_("lan.syncComplete"),

  // Fallback QR / Manual connect
  myQrCode: N_("lan.myQrCode"),
  pairCode: N_("lan.pairCode"),
  scanQr: N_("lan.scanQr"),
  scanFromImage: N_("lan.scanFromImage"),
  manualConnect: N_("lan.manualConnect"),
  addressPlaceholder: N_("lan.addressPlaceholder"),
  pairCodePlaceholder: N_("lan.pairCodePlaceholder"),
  connect: N_("lan.connect"),
  browserPushHint: N_("lan.browserPushHint"),
  copyAddress: N_("lan.copyAddress"),
  addressCopied: N_("lan.addressCopied"),
  legacyCodePrompt: N_("lan.legacyCodePrompt"),

  // Play Handoff
  handoffTitle: N_("lan.handoffTitle"),
  handoffSelectDevice: N_("lan.handoffSelectDevice"),
  handoffNoDevices: N_("lan.handoffNoDevices"),
  handoffSent: N_("lan.handoffSent"),
  handoffReceived: N_("lan.handoffReceived"),
  handoffPlayNow: N_("lan.handoffPlayNow"),
  handoffSourceMissing: N_("lan.handoffSourceMissing"),
  handoffGoReceiveSource: N_("lan.handoffGoReceiveSource"),

  // Contextual quick entries
  quickReceive: N_("lan.quickReceive"),
  quickTransfer: N_("lan.quickTransfer"),
  manageDevices: N_("lan.manageDevices"),

  // Spatial view & simplified action dock
  peerAriaLabel: N_("lan.peerAriaLabel"),
  statusUnpaired: N_("lan.statusUnpaired"),
  moreActions: N_("lan.moreActions"),
  moreOptions: N_("lan.moreOptions"),
  transferSources: N_("lan.transferSources"),
  sendCount: N_("lan.sendCount"),
  pullCount: N_("lan.pullCount"),
  sendMissingSources: N_("lan.sendMissingSources"),
  sourcesMissingOnPeer: N_("lan.sourcesMissingOnPeer"),
  sourcesUpToDate: N_("lan.sourcesUpToDate"),
  lastSynced: N_("lan.lastSynced"),
  neverSynced: N_("lan.neverSynced"),

  // Encrypted site cookie push
  includeSiteCookies: N_("lan.includeSiteCookies"),
  includeSiteCookiesHint: N_("lan.includeSiteCookiesHint"),
  pushSiteCookies: N_("lan.pushSiteCookies"),
  pushingCookies: N_("lan.pushingCookies"),
  cookiesPushed: N_("lan.cookiesPushed"),
  cookiesReceivedToast: N_("lan.cookiesReceivedToast"),
  selectSourceForCookies: N_("lan.selectSourceForCookies"),
} as const;
