import { H } from "@fest-lib/lure";
import {
    loadSettings,
    saveSettings,
    getLastSettingsSaveReport,
    noteSettingsControlSync,
    ensureCapacitorCwspSettingsSeeded,
    ensureCrxCwspSettingsSeeded
} from "com/config/Settings";
import {
    BUILTIN_AI_MODELS,
    resolveEcosystemToken,
    type AppSettings,
    type CoreMode
} from "com/config/SettingsTypes";
import { openAdminDoorFromCore, resolveAdminDoorUrls } from "com/config/admin-doors";
import { sendMessage } from "com/core/UnifiedMessaging";
import { applyTheme } from "core/utils/Theme";
import { setString, StorageKeys } from "core/storage";
import { navigateToView } from "shells/boot";
import { applyAirpadRuntimeFromAppSettings } from "cwsp-shared/remote-connection-runtime";

import {
    buildResponseLanguageOptions,
    buildSpeechLanguageOptions,
    parseFloatInRange,
    parseNumberOrDefault,
    readCheckboxValue,
    readTrimmedControlValue,
    speechLanguageLabel,
    eventTargetElement,
} from "./settings-utils";
import { collectMcpConfigurations, createMcpRow, renderMcpConfigurations } from "./settings-mcp";
import { createSettingsFooter } from "../sections/SettingsFooter";
import { createSettingsHeader } from "../sections/SettingsHeader";
import {
    createAppearanceSection,
    hexFromHue,
    readAppearanceColor,
    readAppearanceColorSource,
    syncAppearanceColorControls,
    syncAppearanceColorSource
} from "../sections/SettingsAppearance";
import { createMarkdownSection } from "../sections/SettingsMarkdown";
import { createAiSection } from "../sections/SettingsAI";
import { createMcpSection } from "../sections/SettingsMcp";
import { createServerSection } from "../sections/SettingsServer";
import { createInstructionsSection } from "../sections/SettingsInstructions";
import { createExtensionSection } from "../sections/SettingsExtension";
import type { SettingsContributionContext } from "com/config/SettingsContributions";
import {
    mountContributions,
    applyContributions,
    collectContributions,
    resolveCwspSettingsBeforeSave,
    contributedTabIds,
    registerBuiltinSettingsContributions,
    resolveSettingsSurface,
    resolveSettingsContributionContext,
    resolveSettingsShellProfile,
    pruneBuiltInSettingsTabs,
    defaultSettingsTabForProfile,
    resolveEffectiveHubSettingsSection,
    canonicalHubSettingsSection,
    hubSettingsSectionPath,
    skuForHubSettingsSection,
    readCwspSku,
    visibleHubSettingsSections,
    rememberSettingsAreaSection,
    resolveSettingsAreaNavMode,
    peekInstalledSiblingSettingsSections,
    refreshInstalledSiblingSettingsSections,
    type HubSettingsSection,
    hasBuiltInSettingsPanel,
    loadSettingsHydratedFromSync,
    persistContributionsViaSync
} from "./settings-contributions";
import {
    androidPackageForSku,
    apkManifestForSku,
    isCwspSku,
    type CwspSku
} from "com/config/ecosystem-skus";
import {
    apkDownloadUrlForSku,
    apkNameForSku,
    apkTokenRequiredForSku,
    crxDownloadUrl,
    crxZipDownloadUrl,
    fetchApkReleaseManifest,
    fetchCrxReleaseManifest,
    resolveApkUpdateBase
} from "com/config/apk-releases";
import {
    checkPwaUpdate,
    forceReloadPwa,
    getInstalledRelatedApps,
    installCurrentPwa,
    installPwaFromManifest,
    updateCurrentPwa,
    updateSiblingPwasFromApi
} from "com/routing/pwa/pwa-install";
import { requestCapacitorSettingsPermissionsAfterSave } from "boot/capacitor-settings-permissions";
import { isCapacitorNative } from "boot/capacitor-permissions";
import { attachSettingsInlineStylesWhenConnected } from "./settings-styles-attach";
import { highlightCodeFields } from "@fest-lib/fl-ui/markdown/highlight";
import {
    pickColorWithHiddenSurface,
    supportsEyeDropper
} from "fl-ui/speed-dial/color-picker";
import "@fest-lib/icon";

export type SettingsViewOptions = {
    isExtension: boolean;
    initialTab?: string;
    /** Hub `/settings/{area}` — when set, contribs follow that SKU. */
    hubSection?: HubSettingsSection;
    onTheme?: (theme: AppSettings["appearance"] extends { theme?: infer T } ? (T extends string ? T : "auto") : "auto") => void;
};

/** PERF: reuse the built tree on reopen — first createSettingsView is the expensive click. */
let cachedSettingsViewRoot: HTMLElement | null = null;

export const resetSettingsViewCache = (): void => {
    cachedSettingsViewRoot = null;
};

export const createSettingsView = (opts: SettingsViewOptions) => {
    const hubSection = opts.hubSection || resolveEffectiveHubSettingsSection() || "hub";
    if (cachedSettingsViewRoot) {
        if (cachedSettingsViewRoot.dataset.hubSettingsSection !== hubSection) {
            cachedSettingsViewRoot = null;
        } else {
            if (opts.initialTab) {
                cachedSettingsViewRoot.dispatchEvent(new CustomEvent("cwsp-settings-resync"));
            }
            return cachedSettingsViewRoot;
        }
    }

    let note: HTMLElement | null = null;
    let noteTimer: ReturnType<typeof setTimeout> | null = null;
    const noteClearMs = () => {
        const surface = resolveSettingsSurface();
        return surface === "capacitor" || surface === "native" ? 8000 : 2500;
    };
    const setNote = (text: string, opts?: { persist?: boolean; tone?: "ok" | "warn" | "err" }) => {
        if (!note) return;
        if (noteTimer) {
            clearTimeout(noteTimer);
            noteTimer = null;
        }
        note.textContent = text;
        note.classList.remove("note--ok", "note--warn", "note--err");
        if (opts?.tone === "ok") note.classList.add("note--ok");
        if (opts?.tone === "warn") note.classList.add("note--warn");
        if (opts?.tone === "err") note.classList.add("note--err");
        if (text && !opts?.persist) {
            noteTimer = setTimeout(() => {
                if (note) {
                    note.textContent = "";
                    note.classList.remove("note--ok", "note--warn", "note--err");
                }
            }, noteClearMs());
        }
    };

    const root = H`<div class="view-settings" data-view="settings">
    ${createSettingsHeader()}
    <div class="settings-screen__body">
      ${createAppearanceSection()}
      ${createMarkdownSection()}
      ${createAiSection()}
      ${createMcpSection()}
      ${createServerSection()}
      ${createInstructionsSection(setNote)}
      ${createExtensionSection()}
    </div>
    ${createSettingsFooter()}
  </div>` as HTMLElement;

    attachSettingsInlineStylesWhenConnected(root);

    // Contributed settings: each view/shell can add its own tab + panel. Mount
    // them now (before tab click handlers are wired below) so they behave like
    // built-in tabs and persist generically through load/save.
    registerBuiltinSettingsContributions();
    const navMode = resolveSettingsAreaNavMode();
    const installedSiblings = peekInstalledSiblingSettingsSections();
    const visibleAreas = visibleHubSettingsSections(navMode, installedSiblings);
    const contributionCtx: SettingsContributionContext = resolveSettingsContributionContext(
        opts.isExtension,
        opts.hubSection
    );
    // WHY: hub URL and launcher sibling nav override SKU; other hosts keep their own.
    if (navMode !== "none") {
        const wanted = opts.hubSection || contributionCtx.hubSection || "hub";
        contributionCtx.hubSection =
            visibleAreas.length && !visibleAreas.includes(wanted) ? "hub" : wanted;
    }
    const settingsProfile = resolveSettingsShellProfile(contributionCtx);
    root.dataset.hubSettingsSection = contributionCtx.hubSection || hubSection;
    mountContributions(root, contributionCtx);

    /* WHY: SKU strip (Shell / Explorer / Document / …) is gone; each host keeps pruneBuiltInSettingsTabs. */

    if (navMode === "launcher" && installedSiblings === null) {
        void refreshInstalledSiblingSettingsSections().then((next) => {
            if (!next.length) return;
            resetSettingsViewCache();
            globalThis.dispatchEvent(new CustomEvent("cwsp-settings-section"));
        });
    }

    pruneBuiltInSettingsTabs(root, settingsProfile);

    // Full desktop host: CWSP tab replaces Server on Capacitor; cwsp-mobile already dropped Server.
    if (
        settingsProfile === "full" &&
        (contributionCtx.surface === "capacitor" || contributionCtx.surface === "native")
    ) {
        root.querySelector('[data-tab-panel="server"]')?.remove();
        root.querySelector('[data-action="switch-settings-tab"][data-tab="server"]')?.remove();
    }

    const hasPanel = (panelId: string) => hasBuiltInSettingsPanel(root, panelId);

    /** Launcher sibling section / fleet row updates that SKU's APK — not always the launcher package. */
    const apkSkuFromEl = (el: Element | null): CwspSku | "" => {
        const raw = String(
            el?.getAttribute("data-apk-sku") ||
                el?.closest("[data-apk-sku-row]")?.getAttribute("data-apk-sku-row") ||
                ""
        ).trim();
        return raw && isCwspSku(raw) && raw !== "crx" ? raw : "";
    };

    const apkUpdateTarget = (
        from?: Element | null
    ): { sku: CwspSku; packageName: string; manifest: string; apkName: string } => {
        const explicit = apkSkuFromEl(from || null);
        const section = canonicalHubSettingsSection(root.dataset.hubSettingsSection || "hub");
        const sku: CwspSku =
            explicit ||
            (resolveSettingsAreaNavMode() !== "none" && section !== "hub"
                ? (skuForHubSettingsSection(section) as CwspSku)
                : ((readCwspSku() || "launcher") as CwspSku));
        return {
            sku,
            packageName: androidPackageForSku(sku) || "",
            manifest: apkManifestForSku(sku),
            apkName: apkNameForSku(sku)
        };
    };

    const apkVersionCode = (value: unknown): number | null => {
        if (typeof value === "number" && Number.isFinite(value)) return value;
        if (typeof value === "string" && value.trim() && value !== "?") {
            const n = Number(value);
            return Number.isFinite(n) ? n : null;
        }
        return null;
    };

    const compareApkVersionName = (remote: string, local: string): number => {
        const parts = (raw: string) =>
            String(raw || "")
                .trim()
                .split(/[+-]/)[0]
                .split(".")
                .map((bit) => Number(String(bit).replace(/[^0-9]/g, "")) || 0);
        const a = parts(remote);
        const b = parts(local);
        if (!String(remote || "").trim() && !String(local || "").trim()) return 0;
        const n = Math.max(a.length, b.length);
        for (let i = 0; i < n; i++) {
            const av = a[i] || 0;
            const bv = b[i] || 0;
            if (av !== bv) return av < bv ? -1 : 1;
        }
        return 0;
    };

    const paintApkVersion = (el: HTMLElement | null, echo: Record<string, unknown>, result?: unknown): void => {
        if (!el) return;
        const anyResult = result as { versionName?: string; versionCode?: number; installed?: boolean } | undefined;
        const name = String(echo.localVersionName || echo.versionName || anyResult?.versionName || "").trim();
        const code = apkVersionCode(echo.localVersionCode ?? echo.versionCode ?? anyResult?.versionCode);
        const sig = String(echo.localSignatureSha256 || echo.signatureSha256 || "").slice(0, 12);
        const remoteName = String(echo.remoteVersionName || "").trim();
        const remoteCode = apkVersionCode(echo.remoteVersionCode);
        const installed =
            echo.installed === false || anyResult?.installed === false
                ? false
                : echo.installed === true ||
                  anyResult?.installed === true ||
                  Boolean(name && code != null && code !== 0);
        const remoteBit =
            remoteCode != null
                ? ` · gateway ${remoteName || "?"} (${remoteCode})`
                : "";
        const src = String(echo.baseUrl || echo.source || "").trim();
        const srcBit = src ? ` · ${src}` : "";
        if (echo.browser === true) {
            el.textContent =
                `Remote: ${remoteName || "?"} (${remoteCode ?? "?"})` + srcBit;
            return;
        }
        if (!installed) {
            el.textContent = `Not installed — Download & install to sideload.${remoteBit}${srcBit}`;
            return;
        }
        el.textContent =
            `Installed: ${name || "?"} (${code ?? "?"})` + (sig ? ` · sig ${sig}…` : "") + remoteBit + srcBit;
    };

    const apkBridgeFields = () => {
        const srcEl = root.querySelector('[data-field="shell.apkUpdateSource"]') as HTMLSelectElement | null;
        const endpointEl = root.querySelector('[data-field="core.endpointUrl"]') as HTMLInputElement | null;
        const tokenEl = root.querySelector('[data-field="core.ecosystemToken"]') as HTMLInputElement | null;
        const insecureEl = root.querySelector('[data-field="core.allowInsecureTls"]') as HTMLInputElement | null;
        return { srcEl, endpointEl, tokenEl, insecureEl };
    };

    /** WHY: picker defaulted to wan while Relay was already 192.168.0.200 — Check still hit WAN. */
    const resolveApkUpdateSource = (s?: { shell?: { apkUpdateSource?: string }; core?: { endpointUrl?: string } }): string => {
        const { srcEl, endpointEl } = apkBridgeFields();
        const picked = String(srcEl?.value || s?.shell?.apkUpdateSource || "").trim().toLowerCase();
        if (picked === "lan" || picked === "relay" || picked === "wan") return picked;
        const ep = String(endpointEl?.value || s?.core?.endpointUrl || "").toLowerCase();
        if (ep.includes("192.168.0.200")) return "lan";
        return "wan";
    };

    const field = (sel: string) => root.querySelector(sel) as HTMLInputElement | HTMLSelectElement | null;
    note = root.querySelector("[data-note]") as HTMLElement | null;

    const apiUrl = field('[data-field="ai.baseUrl"]') as HTMLInputElement | null;
    const apiKey = field('[data-field="ai.apiKey"]') as HTMLInputElement | null;
    const showKey = field('[data-field="ui.showKey"]') as HTMLInputElement | null;
    const model = field('[data-field="ai.model"]') as HTMLSelectElement | null;
    const customModel = field('[data-field="ai.customModel"]') as HTMLInputElement | null;
    const customModelGroup = root.querySelector('[data-field-group="ai.customModel"]') as HTMLElement | null;
    const defaultReasoningEffort = field('[data-field="ai.defaultReasoningEffort"]') as HTMLSelectElement | null;
    const defaultVerbosity = field('[data-field="ai.defaultVerbosity"]') as HTMLSelectElement | null;
    const maxOutputTokens = field('[data-field="ai.maxOutputTokens"]') as HTMLInputElement | null;
    const contextTruncation = field('[data-field="ai.contextTruncation"]') as HTMLSelectElement | null;
    const promptCacheRetention = field('[data-field="ai.promptCacheRetention"]') as HTMLSelectElement | null;
    const maxToolCalls = field('[data-field="ai.maxToolCalls"]') as HTMLInputElement | null;
    const parallelToolCalls = field('[data-field="ai.parallelToolCalls"]') as HTMLInputElement | null;
    const requestTimeoutLow = field('[data-field="ai.requestTimeout.low"]') as HTMLInputElement | null;
    const requestTimeoutMedium = field('[data-field="ai.requestTimeout.medium"]') as HTMLInputElement | null;
    const requestTimeoutHigh = field('[data-field="ai.requestTimeout.high"]') as HTMLInputElement | null;
    const maxRetries = field('[data-field="ai.maxRetries"]') as HTMLInputElement | null;
    const syncCustomModelVisibility = () => {
        const isCustom = (model?.value || "").trim() === "custom";
        if (customModelGroup) customModelGroup.hidden = !isCustom;
        if (customModel) customModel.disabled = !isCustom;
    };

    if (model) {
        model.replaceChildren();
        for (const builtInModel of BUILTIN_AI_MODELS) {
            const option = document.createElement("option");
            option.value = builtInModel;
            option.textContent = builtInModel;
            model.append(option);
        }
        const customOption = document.createElement("option");
        customOption.value = "custom";
        customOption.textContent = "Custom...";
        model.append(customOption);
        model.addEventListener("change", syncCustomModelVisibility);
    }
    customModel?.addEventListener("focus", () => {
        if (!model) return;
        model.value = "custom";
        syncCustomModelVisibility();
    });

    const responseLanguage = field('[data-field="ai.responseLanguage"]') as HTMLSelectElement | null;
    const translateResults = field('[data-field="ai.translateResults"]') as HTMLInputElement | null;
    const generateSvgGraphics = field('[data-field="ai.generateSvgGraphics"]') as HTMLInputElement | null;
    const speechLanguage = field('[data-field="speech.language"]') as HTMLSelectElement | null;
    const theme = field('[data-field="appearance.theme"]') as HTMLSelectElement | null;
    const fontSize = field('[data-field="appearance.fontSize"]') as HTMLSelectElement | null;
    const appearanceColorField = root.querySelector("[data-appearance-color]") as HTMLElement | null;
    const appearanceColorSource = field('[data-field="appearance.colorSource"]') as HTMLSelectElement | null;
    const appearanceHue = field('[data-field="appearance.hue"]') as HTMLInputElement | null;
    const appearanceColor = field('[data-field="appearance.color"]') as HTMLInputElement | null;
    const appearanceEyedropper = root.querySelector('[data-action="appearance-eyedropper"]') as HTMLButtonElement | null;
    if (appearanceEyedropper && !supportsEyeDropper()) {
        appearanceEyedropper.disabled = true;
        appearanceEyedropper.setAttribute("aria-disabled", "true");
        appearanceEyedropper.title = "EyeDropper is available in Chrome / Android 17+";
    }
    const markdownPreset = field('[data-field="appearance.markdown.preset"]') as HTMLSelectElement | null;
    const markdownFontFamily = field('[data-field="appearance.markdown.fontFamily"]') as HTMLSelectElement | null;
    const markdownFontSizePx = field('[data-field="appearance.markdown.fontSizePx"]') as HTMLInputElement | null;
    const markdownLineHeight = field('[data-field="appearance.markdown.lineHeight"]') as HTMLInputElement | null;
    const markdownContentMaxWidthPx = field('[data-field="appearance.markdown.contentMaxWidthPx"]') as HTMLInputElement | null;
    const markdownPrintScale = field('[data-field="appearance.markdown.printScale"]') as HTMLInputElement | null;
    const markdownPageSize = field('[data-field="appearance.markdown.page.size"]') as HTMLSelectElement | null;
    const markdownPageOrientation = field('[data-field="appearance.markdown.page.orientation"]') as HTMLSelectElement | null;
    const markdownPageMarginMm = field('[data-field="appearance.markdown.page.marginMm"]') as HTMLInputElement | null;
    const markdownModuleTypography = field('[data-field="appearance.markdown.modules.typography"]') as HTMLInputElement | null;
    const markdownModuleLists = field('[data-field="appearance.markdown.modules.lists"]') as HTMLInputElement | null;
    const markdownModuleTables = field('[data-field="appearance.markdown.modules.tables"]') as HTMLInputElement | null;
    const markdownModuleCodeBlocks = field('[data-field="appearance.markdown.modules.codeBlocks"]') as HTMLInputElement | null;
    const markdownModuleBlockquotes = field('[data-field="appearance.markdown.modules.blockquotes"]') as HTMLInputElement | null;
    const markdownModuleMedia = field('[data-field="appearance.markdown.modules.media"]') as HTMLInputElement | null;
    const markdownModulePrintBreaks = field('[data-field="appearance.markdown.modules.printBreaks"]') as HTMLInputElement | null;
    const markdownPluginSmartTypography = field('[data-field="appearance.markdown.plugins.smartTypography"]') as HTMLInputElement | null;
    const markdownPluginSoftBreaks = field('[data-field="appearance.markdown.plugins.softBreaksAsBr"]') as HTMLInputElement | null;
    const markdownPluginExternalLinks = field('[data-field="appearance.markdown.plugins.externalLinksNewTab"]') as HTMLInputElement | null;
    const markdownCustomCss = root.querySelector('[data-field="appearance.markdown.customCss"]') as HTMLTextAreaElement | null;
    const markdownPrintCss = root.querySelector('[data-field="appearance.markdown.printCss"]') as HTMLTextAreaElement | null;
    const markdownExtensions = root.querySelector('[data-field="appearance.markdown.extensions"]') as HTMLTextAreaElement | null;
    const ntpEnabled = field('[data-field="core.ntpEnabled"]') as HTMLInputElement | null;
    const coreMode = field('[data-field="core.mode"]') as HTMLSelectElement | null;
    const coreEndpointUrl = field('[data-field="core.endpointUrl"]') as HTMLInputElement | null;
    const coreUserId = field('[data-field="core.userId"]') as HTMLInputElement | null;
    const coreUserKey = field('[data-field="core.userKey"]') as HTMLInputElement | null;
    const coreEcosystemToken = field('[data-field="core.ecosystemToken"]') as HTMLInputElement | null;
    const corePreferBackendSync = field('[data-field="core.preferBackendSync"]') as HTMLInputElement | null;
    const coreEncrypt = field('[data-field="core.encrypt"]') as HTMLInputElement | null;
    const coreAppClientId = field('[data-field="core.appClientId"]') as HTMLInputElement | null;
    const coreAllowInsecureTls = field('[data-field="core.allowInsecureTls"]') as HTMLInputElement | null;
    const coreOpsAllowUnencrypted = field('[data-field="core.ops.allowUnencrypted"]') as HTMLInputElement | null;
    const coreAdminHttps = field('[data-field="core.admin.httpsOrigin"]') as HTMLInputElement | null;
    const coreAdminHttp = field('[data-field="core.admin.httpOrigin"]') as HTMLInputElement | null;
    const coreAdminPath = field('[data-field="core.admin.path"]') as HTMLInputElement | null;
    // WHY: AirPad UI retired — keep schema default true; no Settings checkbox.
    const coreSocketAccessToken = field('[data-field="core.socket.accessToken"]') as HTMLInputElement | null;
    const coreSocketRouteTarget = field('[data-field="core.socket.routeTarget"]') as HTMLInputElement | null;
    const coreSocketClientAccessToken = field('[data-field="core.socket.clientAccessToken"]') as HTMLInputElement | null;
    const coreSocketAllowAccessWithoutUserKey = field(
        '[data-field="core.socket.allowAccessTokenWithoutUserKey"]'
    ) as HTMLInputElement | null;
    const shellMaintainHubSocket = field('[data-field="shell.maintainHubSocketConnection"]') as HTMLInputElement | null;
    const shellClipboardBroadcastTargets = field('[data-field="shell.clipboardBroadcastTargets"]') as HTMLInputElement | null;
    const shellPushLocalClipboard = field('[data-field="shell.pushLocalClipboardToLan"]') as HTMLInputElement | null;
    const shellClipboardPushIntervalMs = field('[data-field="shell.clipboardPushIntervalMs"]') as HTMLInputElement | null;
    const shellClipboard = field('[data-field="shell.enableRemoteClipboardBridge"]') as HTMLInputElement | null;
    const shellAcceptInboundClipboard = field('[data-field="shell.acceptInboundClipboardData"]') as HTMLInputElement | null;
    const shellClipboardInboundAllowIds = field('[data-field="shell.clipboardInboundAllowIds"]') as HTMLInputElement | null;
    const shellAccessTokenBypassClipboardAllow = field(
        '[data-field="shell.accessTokenBypassesClipboardAllowlist"]'
    ) as HTMLInputElement | null;
    const shellClipboardShareDestIds = field('[data-field="shell.clipboardShareDestinationIds"]') as HTMLInputElement | null;
    const shellApplyRemoteDevice = field('[data-field="shell.applyRemoteClipboardToDevice"]') as HTMLInputElement | null;
    const shellAcceptContactsBridge = field('[data-field="shell.acceptContactsBridgeData"]') as HTMLInputElement | null;
    const shellAcceptSmsBridge = field('[data-field="shell.acceptSmsBridgeData"]') as HTMLInputElement | null;
    const shellSms = field('[data-field="shell.enableNativeSms"]') as HTMLInputElement | null;
    const shellContacts = field('[data-field="shell.enableNativeContacts"]') as HTMLInputElement | null;
    const adminPreview = root.querySelector("[data-admin-preview]") as HTMLElement | null;
    const mcpSection = root.querySelector("[data-mcp-section]") as HTMLElement | null;
    const extSection = root.querySelector('[data-section="extension"]') as HTMLElement | null;
    const extTab = root.querySelector('[data-extension-tab]') as HTMLButtonElement | null;

    if (responseLanguage) {
        responseLanguage.replaceChildren();
        const autoOption = document.createElement("option");
        autoOption.value = "auto";
        autoOption.textContent = "Auto-detect";
        responseLanguage.append(autoOption);

        const followOption = document.createElement("option");
        followOption.value = "follow";
        followOption.textContent = "Follow source/context";
        responseLanguage.append(followOption);

        for (const lang of buildResponseLanguageOptions()) {
            const option = document.createElement("option");
            option.value = lang;
            option.textContent = lang === "ru"
                ? "Russian"
                : lang === "en"
                    ? "English"
                    : lang;
            responseLanguage.append(option);
        }
    }

    if (speechLanguage) {
        speechLanguage.replaceChildren();
        for (const lang of buildSpeechLanguageOptions()) {
            const option = document.createElement("option");
            option.value = lang;
            option.textContent = speechLanguageLabel(lang);
            speechLanguage.append(option);
        }
    }

    root.addEventListener("input", (ev) => {
        const el = ev.target as HTMLElement | null;
        if (el?.matches?.('[data-field^="core."]')) refreshAdminDoorPreview();
    });
    root.addEventListener("change", (ev) => {
        const el = ev.target as HTMLElement | null;
        if (el?.matches?.('[data-field^="core."]')) refreshAdminDoorPreview();
    });

    const switchSettingsTab = (tab: string) => {
        const fallback = defaultSettingsTabForProfile(settingsProfile);
        let nextTab = tab || fallback;
        const bodyPanels = () =>
            root.querySelectorAll<HTMLElement>(".settings-screen__body > [data-tab-panel]");
        if (![...bodyPanels()].some((el) => el.getAttribute("data-tab-panel") === nextTab)) {
            const first = bodyPanels()[0];
            nextTab = first?.getAttribute("data-tab-panel") || fallback;
        }
        const tabRoot = root.querySelector('[data-settings-tabs]') as HTMLElement | null;
        tabRoot?.setAttribute("data-active-tab", nextTab);

        const tabButtons = root.querySelectorAll('[data-action="switch-settings-tab"][data-tab]');
        for (const tabButton of Array.from(tabButtons)) {
            const btn = tabButton as HTMLButtonElement;
            const isActive = btn.getAttribute("data-tab") === nextTab;
            btn.classList.toggle("is-active", isActive);
            btn.setAttribute("aria-selected", String(isActive));
        }

        const panels = bodyPanels();
        for (const panel of Array.from(panels)) {
            const el = panel as HTMLElement;
            const isActive = el.getAttribute("data-tab-panel") === nextTab;
            if (isActive) {
                el.removeAttribute("hidden");
            } else {
                el.hidden = true;
            }
            el.classList.toggle("is-active", isActive);
        }
        // NOTE: styles are attached once during init (createSettingsView + onShow).
        // Re-attaching on every tab switch caused unnecessary reflow.
    };

    /*
     * WHY: One-shot per-button listeners die when H/lure or contributions re-stamp the tab strip
     * (and ui-window remounts can orphan them). Capture delegation on the stable root keeps
     * switch-settings-tab alive for built-in and contributed tabs.
     */
    root.addEventListener(
        "click",
        (e) => {
            const t = eventTargetElement(e);
            const sectionBtn = t?.closest?.(
                '[data-action="open-settings-section"][data-section]'
            ) as HTMLElement | null;
            if (sectionBtn && root.contains(sectionBtn)) {
                e.preventDefault();
                e.stopPropagation();
                const next = String(sectionBtn.getAttribute("data-section") || "hub").toLowerCase() as HubSettingsSection;
                rememberSettingsAreaSection(next);
                resetSettingsViewCache();
                // WHY: Capacitor launcher must not push `/settings/{area}` (WebView reload 404).
                if (resolveSettingsAreaNavMode() === "hub") {
                    const pathSeg = hubSettingsSectionPath(next);
                    navigateToView("settings", pathSeg ? { section: pathSeg } : {});
                } else {
                    globalThis.dispatchEvent(
                        new CustomEvent("cwsp-settings-section", { detail: { section: next } })
                    );
                }
                return;
            }
            const tabBtn = t?.closest?.(
                '[data-action="switch-settings-tab"][data-tab]'
            ) as HTMLElement | null;
            if (!tabBtn || !root.contains(tabBtn)) return;
            e.preventDefault();
            e.stopPropagation();
            switchSettingsTab(
                tabBtn.getAttribute("data-tab") || defaultSettingsTabForProfile(settingsProfile)
            );
        },
        true
    );

    const resolveInitialTab = (raw?: string): string => {
        const fallback = defaultSettingsTabForProfile(settingsProfile);
        const normalized = (raw || "").trim().toLowerCase();
        if (!normalized) return fallback;
        if (normalized === "style" || normalized === "styles" || normalized === "styling") {
            return hasPanel("markdown") ? "markdown" : fallback;
        }
        const availableTabs = new Set([
            ...(hasPanel("appearance") ? ["appearance"] : []),
            ...(hasPanel("markdown") ? ["markdown"] : []),
            ...(hasPanel("ai") ? ["ai"] : []),
            ...(hasPanel("mcp") ? ["mcp"] : []),
            ...(hasPanel("server") ? ["server"] : []),
            ...(hasPanel("instructions") ? ["instructions"] : []),
            ...(hasPanel("extension") ? ["extension"] : []),
            ...contributedTabIds(contributionCtx)
        ]);
        return availableTabs.has(normalized) ? normalized : fallback;
    };

    const buildCoreSnapshotForAdminPreview = (): AppSettings["core"] => {
        const eco =
            coreEcosystemToken?.value?.trim() ||
            coreUserKey?.value?.trim() ||
            coreSocketAccessToken?.value?.trim() ||
            "";
        return {
        mode: ((coreMode?.value as CoreMode) || "native") as CoreMode,
        endpointUrl: coreEndpointUrl?.value?.trim() || "",
        userId: coreUserId?.value?.trim() || "",
        ecosystemToken: eco,
        userKey: eco,
        encrypt: Boolean(coreEncrypt?.checked),
        preferBackendSync: (corePreferBackendSync?.checked ?? true) !== false,
        appClientId: coreAppClientId?.value?.trim() || "",
        allowInsecureTls: Boolean(coreAllowInsecureTls?.checked),
        useCoreIdentityForAirPad: true,
        socket: {
            accessToken: eco,
            routeTarget: coreSocketRouteTarget?.value?.trim() || "",
            selfId: "",
            clientAccessToken: coreSocketClientAccessToken?.value?.trim() || "",
            allowAccessTokenWithoutUserKey: Boolean(coreSocketAllowAccessWithoutUserKey?.checked),
        },
        admin: {
            httpsOrigin: coreAdminHttps?.value?.trim() || "",
            httpOrigin: coreAdminHttp?.value?.trim() || "",
            path: coreAdminPath?.value?.trim() || "/",
        },
        ops: {
            allowUnencrypted: Boolean(coreOpsAllowUnencrypted?.checked),
        },
    };
    };

    const refreshAdminDoorPreview = () => {
        if (!adminPreview) return;
        const urls = resolveAdminDoorUrls(buildCoreSnapshotForAdminPreview());
        adminPreview.textContent = `Resolved: ${urls.https} · ${urls.http}`;
    };

    const openExplorerPath = (path: string) => {
        try {
            setString(StorageKeys.EXPLORER_PATH, path);
            navigateToView("explorer");
            void sendMessage({
                type: "content-explorer",
                destination: "explorer",
                data: {
                    action: "view",
                    path
                },
                metadata: {
                    source: "settings"
                }
            });
            setNote(`Explorer: ${path}`);
        } catch (error) {
            console.warn("[Settings] Failed to open explorer path:", error);
            setNote("Failed to open Explorer path.");
        }
    };

    const loadSettingsForView = async () => {
        if (contributionCtx.surface === "capacitor" || contributionCtx.surface === "native") {
            await ensureCapacitorCwspSettingsSeeded().catch(() => null);
        }
        if (contributionCtx.surface === "crx" || contributionCtx.isExtension) {
            // WHY: force L-110-crx before Neutralino hydrate can suggest desk L-110.
            await ensureCrxCwspSettingsSeeded().catch(() => null);
        }
        // WHY: Neutralino/WebNative/gateway register settings:get — backend (portable) wins over IDB.
        return loadSettingsHydratedFromSync(() => loadSettings());
    };

    /** Hydrated snapshot for action handlers (ecosystem token may not be in a pruned CWSP tab). */
    let latestSettings: AppSettings | null = null;

    void Promise.resolve(loadSettingsForView()).then((s) => {
            latestSettings = s;
            if (apiUrl) apiUrl.value = (s?.ai?.baseUrl || "").trim();
            if (apiKey) apiKey.value = (s?.ai?.apiKey || "").trim();
            const savedModel = (s?.ai?.model || "gpt-6-luna").trim();
            const savedCustomModel = (s?.ai?.customModel || "").trim();
            if (model) {
                const hasBuiltin = BUILTIN_AI_MODELS.includes(savedModel as (typeof BUILTIN_AI_MODELS)[number]);
                if (savedModel === "custom" || (!hasBuiltin && !!savedModel)) {
                    model.value = "custom";
                    if (customModel) customModel.value = savedCustomModel || savedModel;
                } else {
                    model.value = hasBuiltin ? savedModel : "gpt-6-luna";
                    if (customModel) customModel.value = savedCustomModel;
                }
                syncCustomModelVisibility();
            }
            if (defaultReasoningEffort) defaultReasoningEffort.value = (s?.ai?.defaultReasoningEffort || "medium") as any;
            if (defaultVerbosity) defaultVerbosity.value = (s?.ai?.defaultVerbosity || "medium") as any;
            if (maxOutputTokens) maxOutputTokens.value = String(s?.ai?.maxOutputTokens ?? 400000);
            if (contextTruncation) contextTruncation.value = (s?.ai?.contextTruncation || "disabled") as any;
            if (promptCacheRetention) promptCacheRetention.value = (s?.ai?.promptCacheRetention || "in-memory") as any;
            if (maxToolCalls) maxToolCalls.value = String(s?.ai?.maxToolCalls ?? 8);
            if (parallelToolCalls) parallelToolCalls.checked = (s?.ai?.parallelToolCalls ?? true) !== false;
            if (requestTimeoutLow) requestTimeoutLow.value = String(s?.ai?.requestTimeout?.low ?? 60000);
            if (requestTimeoutMedium) requestTimeoutMedium.value = String(s?.ai?.requestTimeout?.medium ?? 300000);
            if (requestTimeoutHigh) requestTimeoutHigh.value = String(s?.ai?.requestTimeout?.high ?? 900000);
            if (maxRetries) maxRetries.value = String(s?.ai?.maxRetries ?? 2);
            if (responseLanguage) responseLanguage.value = (s?.ai?.responseLanguage || "auto") as any;
            if (translateResults) translateResults.checked = Boolean(s?.ai?.translateResults);
            if (generateSvgGraphics) generateSvgGraphics.checked = Boolean(s?.ai?.generateSvgGraphics);
            if (speechLanguage) speechLanguage.value = (s?.speech?.language || "en-US") as any;
            if (theme) theme.value = (s?.appearance?.theme || "auto") as any;
            if (fontSize) fontSize.value = (s?.appearance?.fontSize || "medium") as any;
            if (appearanceColorField) {
                appearanceColorField.hidden = false;
                syncAppearanceColorSource(root, String(s?.appearance?.colorSource || "auto"));
                syncAppearanceColorControls(root, String(s?.appearance?.color || ""));
            }
            if (markdownPreset) markdownPreset.value = (s?.appearance?.markdown?.preset || "default") as any;
            if (markdownFontFamily) markdownFontFamily.value = (s?.appearance?.markdown?.fontFamily || "system") as any;
            if (markdownFontSizePx) markdownFontSizePx.value = String(s?.appearance?.markdown?.fontSizePx ?? 16);
            if (markdownLineHeight) markdownLineHeight.value = String(s?.appearance?.markdown?.lineHeight ?? 1.7);
            if (markdownContentMaxWidthPx) markdownContentMaxWidthPx.value = String(s?.appearance?.markdown?.contentMaxWidthPx ?? 860);
            if (markdownPrintScale) markdownPrintScale.value = String(s?.appearance?.markdown?.printScale ?? 1);
            if (markdownPageSize) markdownPageSize.value = (s?.appearance?.markdown?.page?.size || "auto") as any;
            if (markdownPageOrientation) markdownPageOrientation.value = (s?.appearance?.markdown?.page?.orientation || "portrait") as any;
            if (markdownPageMarginMm) markdownPageMarginMm.value = String(s?.appearance?.markdown?.page?.marginMm ?? 12);
            if (markdownModuleTypography) markdownModuleTypography.checked = (s?.appearance?.markdown?.modules?.typography ?? true) !== false;
            if (markdownModuleLists) markdownModuleLists.checked = (s?.appearance?.markdown?.modules?.lists ?? true) !== false;
            if (markdownModuleTables) markdownModuleTables.checked = (s?.appearance?.markdown?.modules?.tables ?? true) !== false;
            if (markdownModuleCodeBlocks) markdownModuleCodeBlocks.checked = (s?.appearance?.markdown?.modules?.codeBlocks ?? true) !== false;
            if (markdownModuleBlockquotes) markdownModuleBlockquotes.checked = (s?.appearance?.markdown?.modules?.blockquotes ?? true) !== false;
            if (markdownModuleMedia) markdownModuleMedia.checked = (s?.appearance?.markdown?.modules?.media ?? true) !== false;
            if (markdownModulePrintBreaks) markdownModulePrintBreaks.checked = (s?.appearance?.markdown?.modules?.printBreaks ?? true) !== false;
            if (markdownPluginSmartTypography) markdownPluginSmartTypography.checked = Boolean(s?.appearance?.markdown?.plugins?.smartTypography);
            if (markdownPluginSoftBreaks) markdownPluginSoftBreaks.checked = Boolean(s?.appearance?.markdown?.plugins?.softBreaksAsBr);
            if (markdownPluginExternalLinks) markdownPluginExternalLinks.checked = (s?.appearance?.markdown?.plugins?.externalLinksNewTab ?? true) !== false;
            if (markdownCustomCss) markdownCustomCss.value = (s?.appearance?.markdown?.customCss || "").trim();
            if (markdownPrintCss) markdownPrintCss.value = (s?.appearance?.markdown?.printCss || "").trim();
            if (markdownExtensions) {
                const extensions = Array.isArray(s?.appearance?.markdown?.extensions)
                    ? s.appearance?.markdown?.extensions
                    : [];
                markdownExtensions.value = extensions.length > 0
                    ? JSON.stringify(extensions, null, 2)
                    : "";
            }
            if (ntpEnabled) ntpEnabled.checked = Boolean(s?.core?.ntpEnabled);
            if (coreMode) coreMode.value = (s?.core?.mode || "native") as string;
            if (coreEndpointUrl) coreEndpointUrl.value = (s?.core?.endpointUrl || "").trim();
            if (coreUserId) coreUserId.value = (s?.core?.userId || "").trim();
            {
                const eco =
                    String(s?.core?.ecosystemToken || "").trim() ||
                    String(s?.core?.userKey || "").trim() ||
                    String(s?.core?.socket?.accessToken || s?.core?.socket?.airpadAuthToken || "").trim();
                if (coreEcosystemToken) coreEcosystemToken.value = eco;
                if (coreUserKey) coreUserKey.value = eco;
                if (coreSocketAccessToken) coreSocketAccessToken.value = eco;
            }
            if (corePreferBackendSync) corePreferBackendSync.checked = (s?.core?.preferBackendSync ?? true) !== false;
            if (coreEncrypt) coreEncrypt.checked = Boolean(s?.core?.encrypt);
            if (coreAppClientId) coreAppClientId.value = (s?.core?.appClientId || "").trim();
            if (coreSocketRouteTarget) {
                coreSocketRouteTarget.value = (
                    (s?.core?.socket?.routeTarget || s?.core?.socket?.selfId || "") as string
                ).trim();
            }
            if (coreSocketClientAccessToken) {
                coreSocketClientAccessToken.value = (s?.core?.socket?.clientAccessToken || "").trim();
            }
            if (coreSocketAllowAccessWithoutUserKey) {
                coreSocketAllowAccessWithoutUserKey.checked =
                    (s?.core?.socket?.allowAccessTokenWithoutUserKey ?? false) === true;
            }
            if (coreAllowInsecureTls) coreAllowInsecureTls.checked = Boolean(s?.core?.allowInsecureTls);
            if (coreOpsAllowUnencrypted) coreOpsAllowUnencrypted.checked = Boolean(s?.core?.ops?.allowUnencrypted);
            if (coreAdminHttps) coreAdminHttps.value = (s?.core?.admin?.httpsOrigin || "").trim();
            if (coreAdminHttp) coreAdminHttp.value = (s?.core?.admin?.httpOrigin || "").trim();
            if (coreAdminPath) coreAdminPath.value = (s?.core?.admin?.path || "/").trim() || "/";
            if (shellMaintainHubSocket) shellMaintainHubSocket.checked = Boolean(s?.shell?.maintainHubSocketConnection);
            if (shellClipboardBroadcastTargets) {
                shellClipboardBroadcastTargets.value = (s?.shell?.clipboardBroadcastTargets || "").trim();
            }
            if (shellPushLocalClipboard) {
                shellPushLocalClipboard.checked = Boolean(s?.shell?.pushLocalClipboardToLan);
            }
            if (shellClipboardPushIntervalMs) {
                const iv = Number(s?.shell?.clipboardPushIntervalMs);
                shellClipboardPushIntervalMs.value = String(
                    Number.isFinite(iv) && iv >= 800 ? Math.min(Math.round(iv), 60000) : 2000
                );
            }
            if (shellClipboard) shellClipboard.checked = (s?.shell?.enableRemoteClipboardBridge ?? true) !== false;
            if (shellAcceptInboundClipboard) {
                shellAcceptInboundClipboard.checked = (s?.shell?.acceptInboundClipboardData ?? true) !== false;
            }
            if (shellClipboardInboundAllowIds) {
                shellClipboardInboundAllowIds.value = (s?.shell?.clipboardInboundAllowIds || "").trim();
            }
            if (shellAccessTokenBypassClipboardAllow) {
                shellAccessTokenBypassClipboardAllow.checked =
                    (s?.shell?.accessTokenBypassesClipboardAllowlist ?? false) === true;
            }
            if (shellClipboardShareDestIds) {
                shellClipboardShareDestIds.value = (s?.shell?.clipboardShareDestinationIds || "").trim();
            }
            if (shellApplyRemoteDevice) shellApplyRemoteDevice.checked = (s?.shell?.applyRemoteClipboardToDevice ?? true) !== false;
            if (shellAcceptContactsBridge) {
                shellAcceptContactsBridge.checked = (s?.shell?.acceptContactsBridgeData ?? false) === true;
            }
            if (shellAcceptSmsBridge) {
                shellAcceptSmsBridge.checked = isCapacitorNative()
                    ? false
                    : (s?.shell?.acceptSmsBridgeData ?? false) === true;
            }
            if (shellSms) {
                shellSms.checked = isCapacitorNative()
                    ? false
                    : (s?.shell?.enableNativeSms ?? false) === true;
            }
            if (shellContacts) shellContacts.checked = (s?.shell?.enableNativeContacts ?? true) !== false;
            refreshAdminDoorPreview();
            renderMcpConfigurations(mcpSection, Array.isArray(s?.ai?.mcp) ? s.ai.mcp : []);
            applyAirpadRuntimeFromAppSettings(s);
            applyTheme(s);
            applyContributions(root, s, contributionCtx);
            highlightCodeFields(root);
            opts.onTheme?.(((s?.appearance?.theme as string) || "auto") as "auto" | "light" | "dark");
            // Capacitor: local package only — remote check used to block the UI on a dead WAN host.
            if (isCapacitorNative()) {
                void import("com/routing/native/cws-bridge")
                    .then(async (m) => {
                        const hints = [
                            ...root.querySelectorAll<HTMLElement>("[data-apk-local-version]")
                        ];
                        if (!hints.length) return;
                        await Promise.all(
                            hints.map(async (el) => {
                                const target = apkUpdateTarget(el);
                                try {
                                    const info = await m.invokeCwsNative("app:info", target);
                                    paintApkVersion(
                                        el,
                                        ((info as { echo?: Record<string, unknown> })?.echo ||
                                            {}) as Record<string, unknown>,
                                        info
                                    );
                                } catch {
                                    /* native bridge unavailable */
                                }
                            })
                        );
                    })
                    .catch(() => {
                        /* native bridge unavailable */
                    });
            } else {
                void getInstalledRelatedApps().then((rows) => {
                    if (!rows.length) return;
                    const status = root.querySelector("[data-pwa-status]") as HTMLElement | null;
                    if (!status) return;
                    const labels = rows
                        .map((row) => String(row?.id || row?.url || row?.platform || "").trim())
                        .filter(Boolean);
                    if (labels.length) {
                        status.textContent = `Installed related app${labels.length === 1 ? "" : "s"}: ${labels.slice(0, 4).join(", ")}`;
                    }
                });
            }
        })
        .catch(() => {
            renderMcpConfigurations(mcpSection, []);
            highlightCodeFields(root);
        });

    showKey?.addEventListener("change", () => {
        if (!apiKey || !showKey) return;
        apiKey.type = showKey.checked ? "text" : "password";
    });

    const previewAppearanceColor = (patch: { color?: string; colorSource?: string }) => {
        void (async () => {
            try {
                const cur = await loadSettings();
                applyTheme({
                    ...cur,
                    appearance: { ...(cur.appearance || {}), ...patch }
                });
            } catch {
                applyTheme({ appearance: { theme: "auto", fontSize: "medium", ...patch } } as AppSettings);
            }
        })();
    };

    appearanceColorField?.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement | null)?.closest?.(".appearance-swatch") as HTMLButtonElement | null;
        if (!btn) return;
        const next = btn.dataset.color ?? "";
        syncAppearanceColorSource(root, "custom");
        syncAppearanceColorControls(root, next);
        previewAppearanceColor({ color: next, colorSource: "custom" });
    });

    appearanceColorSource?.addEventListener("change", () => {
        const next = readAppearanceColorSource(root);
        syncAppearanceColorSource(root, next);
        previewAppearanceColor({
            colorSource: next,
            color: next === "custom" ? readAppearanceColor(root) : undefined
        });
    });

    appearanceHue?.addEventListener("input", () => {
        const next = hexFromHue(Number(appearanceHue.value));
        syncAppearanceColorSource(root, "custom");
        syncAppearanceColorControls(root, next);
        previewAppearanceColor({ color: next, colorSource: "custom" });
    });

    appearanceColor?.addEventListener("input", () => {
        const next = appearanceColor.value || "";
        syncAppearanceColorSource(root, "custom");
        syncAppearanceColorControls(root, next);
        previewAppearanceColor({ color: next, colorSource: "custom" });
    });

    appearanceEyedropper?.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (appearanceEyedropper.disabled) return;
        /*
         * Hide the Settings window/view while sampling so the user can pick the
         * wallpaper or another surface; restored after the picker settles.
         */
        const surface =
            root.closest<HTMLElement>("ui-window, .env-ui-window") || root;
        void pickColorWithHiddenSurface(surface).then((hex) => {
            if (!hex) return;
            syncAppearanceColorSource(root, "custom");
            syncAppearanceColorControls(root, hex);
            previewAppearanceColor({ color: hex, colorSource: "custom" });
        });
    });

    theme?.addEventListener("change", () => {
        const t = ((theme.value as string) || "auto") as AppSettings["appearance"]["theme"];
        void (async () => {
            try {
                const cur = await loadSettings();
                applyTheme({
                    ...cur,
                    appearance: { ...(cur.appearance || {}), theme: t },
                });
            } catch {
                applyTheme({ appearance: { theme: t, fontSize: "medium" } } as AppSettings);
            }
            opts.onTheme?.(t);
        })();
    });

    root.addEventListener("click", (e) => {
        const t = eventTargetElement(e);
        const addMcpBtn = t?.closest?.('button[data-action="add-mcp-server"]') as HTMLButtonElement | null;
        if (addMcpBtn && mcpSection) {
            mcpSection.querySelector(".mcp-empty-note")?.remove();
            mcpSection.appendChild(createMcpRow({
                id: `mcp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
                serverLabel: "",
                origin: "",
                clientKey: "",
                secretKey: "",
            }));
            return;
        }

        const removeMcpBtn = t?.closest?.('button[data-action="remove-mcp-server"]') as HTMLButtonElement | null;
        if (removeMcpBtn) {
            removeMcpBtn.closest(".mcp-row")?.remove();
            if (mcpSection && !mcpSection.querySelector("[data-mcp-id]")) {
                renderMcpConfigurations(mcpSection, []);
            }
            return;
        }

        const openUserStylesBtn = t?.closest?.('button[data-action="open-user-styles"]') as HTMLButtonElement | null;
        if (openUserStylesBtn) {
            openExplorerPath("/user/styles/");
            return;
        }

        const openAssetsReadonlyBtn = t?.closest?.('button[data-action="open-assets-readonly"]') as HTMLButtonElement | null;
        if (openAssetsReadonlyBtn) {
            openExplorerPath("/assets/");
            return;
        }

        const openAdminHttpsBtn = t?.closest?.('button[data-action="open-admin-https"]') as HTMLButtonElement | null;
        if (openAdminHttpsBtn) {
            openAdminDoorFromCore(buildCoreSnapshotForAdminPreview(), "https");
            return;
        }

        const openAdminHttpBtn = t?.closest?.('button[data-action="open-admin-http"]') as HTMLButtonElement | null;
        if (openAdminHttpBtn) {
            openAdminDoorFromCore(buildCoreSnapshotForAdminPreview(), "http");
            return;
        }

        const copyAdminHttpsBtn = t?.closest?.('button[data-action="copy-admin-https"]') as HTMLButtonElement | null;
        if (copyAdminHttpsBtn) {
            const urls = resolveAdminDoorUrls(buildCoreSnapshotForAdminPreview());
            void navigator.clipboard?.writeText?.(urls.https).then(
                () => setNote("HTTPS admin URL copied."),
                () => setNote("Copy failed.")
            );
            return;
        }

        const copyAdminHttpBtn = t?.closest?.('button[data-action="copy-admin-http"]') as HTMLButtonElement | null;
        if (copyAdminHttpBtn) {
            const urls = resolveAdminDoorUrls(buildCoreSnapshotForAdminPreview());
            void navigator.clipboard?.writeText?.(urls.http).then(
                () => setNote("HTTP admin URL copied."),
                () => setNote("Copy failed.")
            );
            return;
        }

        const openNativeSettingsBtn = t?.closest?.('button[data-action="open-native-app-settings"]') as HTMLButtonElement | null;
        if (openNativeSettingsBtn) {
            void import("shared/native/clipboard-device")
                .then((m) => m.openAppClipboardRelatedSettings())
                .then(() => setNote("App settings opened (native shell only)."))
                .catch(() => setNote("Native settings unavailable in this context."));
            return;
        }

        const openNativeNotifBtn = t?.closest?.('button[data-action="open-native-notification-settings"]') as HTMLButtonElement | null;
        if (openNativeNotifBtn) {
            void import("shared/native/clipboard-device")
                .then((m) => m.openNativeNotificationSettings?.())
                .then(() => setNote("Notification settings opened (native shell only)."))
                .catch(() => setNote("Native settings unavailable in this context."));
            return;
        }

        const crxPairBtn = t?.closest?.(
            'button[data-action="crx-control-pair"]'
        ) as HTMLButtonElement | null;
        const crxUnpairBtn = t?.closest?.(
            'button[data-action="crx-control-unpair"]'
        ) as HTMLButtonElement | null;
        if (crxPairBtn || crxUnpairBtn) {
            void (async () => {
                const statusEl = root.querySelector(
                    "[data-crx-control-status]"
                ) as HTMLElement | null;
                const notifySw = () => {
                    try {
                        (globalThis as { chrome?: { runtime?: { sendMessage?: (m: unknown) => void } } })
                            .chrome?.runtime?.sendMessage?.({ type: "cwsp-control-session-changed" });
                    } catch {
                        /* SW optional */
                    }
                };
                try {
                    const m = await import("com/config/settings/crx-control-session");
                    if (crxUnpairBtn) {
                        await m.clearCrxControlSession();
                        if (statusEl) statusEl.textContent = await m.formatCrxControlSessionStatus();
                        setNote("Control unpaired — Copy & Share / Paste by CWSP disabled.", {
                            tone: "warn"
                        });
                        notifySw();
                        return;
                    }
                    const localHub = String(
                        (root.querySelector('[data-field="shell.localHubUrl"]') as HTMLInputElement | null)
                            ?.value || ""
                    ).trim();
                    const preferredOrigin = String(
                        document.documentElement.dataset.cwspControlOrigin || ""
                    ).trim();
                    if (statusEl) statusEl.textContent = "Control: waiting for pairing dialog…";
                    setNote("Enter public token + device code in the pairing dialog…");
                    const result = await m.pairCrxControlWithModal({
                        localHubUrl: localHub,
                        preferredOrigins: preferredOrigin ? [preferredOrigin] : []
                    });
                    if (result.cancelled) {
                        if (statusEl) statusEl.textContent = await m.formatCrxControlSessionStatus();
                        setNote("Pairing cancelled.");
                        return;
                    }
                    if (statusEl) {
                        statusEl.textContent = result.ok
                            ? await m.formatCrxControlSessionStatus()
                            : `Control: ${result.error}`;
                    }
                    if (result.ok) {
                        setNote(`Paired Control at ${result.session.controlHost} (persistent).`);
                        notifySw();
                    } else {
                        setNote(result.error, { tone: "warn" });
                    }
                } catch (err) {
                    setNote(
                        `Control pairing unavailable: ${err instanceof Error ? err.message : String(err)}`,
                        { tone: "warn" }
                    );
                }
            })();
            return;
        }

        const pairRefreshBtn = t?.closest?.(
            'button[data-action="control-pairing-refresh"]'
        ) as HTMLButtonElement | null;
        const pairRegenBtn = t?.closest?.(
            'button[data-action="control-public-token-regenerate"]'
        ) as HTMLButtonElement | null;
        if (pairRefreshBtn || pairRegenBtn) {
            const userClicked = Boolean((e as MouseEvent)?.isTrusted);
            void (async () => {
                // SECURITY: public SPA must not poll loopback /service/pair/display (403 flood).
                try {
                    const host = String(location.hostname || "");
                    const publicHttps =
                        location.protocol === "https:" &&
                        host !== "localhost" &&
                        host !== "127.0.0.1";
                    if (publicHttps) {
                        if (userClicked) {
                            setNote(
                                "Pairing codes are shown on the device (phone/desk), not in the public Control SPA.",
                                { tone: "warn" }
                            );
                        }
                        return;
                    }
                } catch {
                    /* continue for native/desk */
                }
                const codeEl = root.querySelector(
                    "input[data-control-device-code], [data-control-device-code]"
                ) as HTMLInputElement | HTMLElement | null;
                const tokenEl = root.querySelector(
                    "input[data-control-public-token], [data-control-public-token]"
                ) as HTMLInputElement | HTMLElement | null;
                const codeMeta = root.querySelector(
                    '[data-secret-meta="control-device-code"]'
                ) as HTMLElement | null;
                const tokenMeta = root.querySelector(
                    '[data-secret-meta="control-public-token"]'
                ) as HTMLElement | null;
                const paint = (echo: Record<string, unknown>) => {
                    const code = String(echo.deviceCode || "").trim();
                    const left = Math.max(1, Math.round(Number(echo.expiresInMs || 0) / 1000));
                    const pub = String(echo.publicToken || "").trim();
                    if (codeEl instanceof HTMLInputElement) {
                        codeEl.value = code;
                    } else if (codeEl) {
                        codeEl.textContent = code ? `Code: ${code} (${left}s)` : "Code: …";
                    }
                    if (tokenEl instanceof HTMLInputElement) {
                        tokenEl.value = pub;
                    } else if (tokenEl) {
                        tokenEl.textContent = pub ? `Public token: ${pub}` : "Public token: …";
                    }
                    if (codeMeta) codeMeta.textContent = code ? `Expires in ${left}s` : "";
                    if (tokenMeta) tokenMeta.textContent = pub ? "Stable until regenerated" : "";
                };
                try {
                    if (userClicked) {
                        setNote(pairRegenBtn ? "Regenerating public token…" : "Refreshing pairing code…", {
                            tone: "warn"
                        });
                    }
                    // Capacitor native bridge first.
                    try {
                        const { invokeCwsNative } = await import("com/routing/native/cws-bridge");
                        const channel = pairRegenBtn
                            ? "control:public-token:regenerate"
                            : "control:pairing:status";
                        const result = await invokeCwsNative(channel, {});
                        const echo =
                            (result as any)?.controlPairing ||
                            (result as any)?.echo ||
                            {};
                        if (echo?.deviceCode || echo?.publicToken) {
                            paint(echo);
                            if (userClicked) {
                                setNote(
                                    pairRegenBtn
                                        ? "New public token generated — update the Control SPA."
                                        : "Pairing code refreshed.",
                                    { tone: "ok" }
                                );
                            }
                            return;
                        }
                    } catch {
                        /* desk Neutralino below */
                    }
                    // Neutralino desk Control (loopback) — desk API key from auth globals.
                    const g = globalThis as {
                        __CWSP_CONTROL_API_KEY__?: string;
                        __CWSP_CONTROL_PORT__?: number;
                    };
                    const port = Number(g.__CWSP_CONTROL_PORT__ || 29110) || 29110;
                    const apiKey = String(g.__CWSP_CONTROL_API_KEY__ || "cwsp-neutralino-local").trim();
                    const path = pairRegenBtn
                        ? "/service/pair/regenerate-public-token"
                        : "/service/pair/display";
                    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
                        method: pairRegenBtn ? "POST" : "GET",
                        headers: {
                            Accept: "application/json",
                            "Content-Type": "application/json",
                            "X-API-Key": apiKey
                        },
                        body: pairRegenBtn ? "{}" : undefined
                    });
                    if (!res.ok) throw new Error(`Control HTTP ${res.status}`);
                    paint((await res.json()) as Record<string, unknown>);
                    if (userClicked) {
                        setNote(
                            pairRegenBtn
                                ? "New public token generated — update the Control SPA."
                                : "Pairing code refreshed.",
                            { tone: "ok" }
                        );
                    }
                } catch (e) {
                    if (userClicked) {
                        setNote(String((e as Error)?.message || e || "Pairing status unavailable"), {
                            tone: "err"
                        });
                    }
                }
            })();
            return;
        }

        const filesPickSaf = t?.closest?.('button[data-action="files-storage-pick-saf"]') as HTMLButtonElement | null;
        const filesClearSaf = t?.closest?.('button[data-action="files-storage-clear-saf"]') as HTMLButtonElement | null;
        const filesShowPaths = t?.closest?.('button[data-action="files-storage-show-paths"]') as HTMLButtonElement | null;
        const filesShareReadme = t?.closest?.('button[data-action="files-storage-share-readme"]') as HTMLButtonElement | null;
        const filesOpenExplorer = t?.closest?.('button[data-action="files-storage-open-explorer"]') as HTMLButtonElement | null;
        const filesPermStatus = t?.closest?.('button[data-action="files-storage-perm-status"]') as HTMLButtonElement | null;
        const filesRequestMedia = t?.closest?.('button[data-action="files-storage-request-media"]') as HTMLButtonElement | null;
        const filesRequestAllFiles = t?.closest?.('button[data-action="files-storage-request-all-files"]') as HTMLButtonElement | null;
        if (
            filesPickSaf ||
            filesClearSaf ||
            filesShowPaths ||
            filesShareReadme ||
            filesOpenExplorer ||
            filesPermStatus ||
            filesRequestMedia ||
            filesRequestAllFiles
        ) {
            void (async () => {
                try {
                    const { invokeCwsNative } = await import("com/routing/native/cws-bridge");
                    const s = await loadSettings();
                    const safEl = root.querySelector("[data-files-saf-uri]") as HTMLElement | null;
                    const pathsEl = root.querySelector("[data-files-storage-paths]") as HTMLElement | null;
                    const permEl = root.querySelector("[data-files-perm-status]") as HTMLElement | null;
                    const paintSaf = (uri: string) => {
                        if (!safEl) return;
                        const u = String(uri || "").trim();
                        safEl.textContent = u
                            ? `SAF folder: ${u.length > 72 ? `${u.slice(0, 36)}…${u.slice(-28)}` : u}`
                            : "SAF folder: (not set)";
                    };
                    const paintPerm = (echo: Record<string, unknown>) => {
                        if (!permEl) return;
                        permEl.textContent =
                            `Media/storage runtime: ${echo.runtimeGranted === true ? "granted" : "missing"}` +
                            (echo.missingRuntime ? ` (${echo.missingRuntime})` : "") +
                            `\nAll-files access: ${echo.allFilesAccess === true ? "granted" : "not granted"}` +
                            (echo.note ? `\n${echo.note}` : "");
                    };
                    if (filesClearSaf) {
                        s.shell = { ...(s.shell || {}), filesIncomingDir: "", filesLandingMode: s.shell?.filesLandingMode || "app" };
                        await saveSettings(s);
                        paintSaf("");
                        setNote("SAF folder cleared.", { tone: "ok" });
                        return;
                    }
                    const channel = filesPickSaf
                        ? "files:storage:pick-landing"
                        : filesShareReadme
                          ? "files:storage:share-readme"
                          : filesOpenExplorer
                            ? "files:storage:open-explorer"
                            : filesRequestMedia
                              ? "files:storage:request-media"
                              : filesRequestAllFiles
                                ? "files:storage:request-all-files"
                                : filesPermStatus
                                  ? "files:storage:permissions-status"
                                  : "files:storage:status";
                    const stagingEl = root.querySelector(
                        '[data-field="shell.filesStagingRoot"]'
                    ) as HTMLSelectElement | null;
                    const landingEl = root.querySelector(
                        '[data-field="shell.filesLandingMode"]'
                    ) as HTMLSelectElement | null;
                    setNote(
                        filesPickSaf
                            ? "Opening folder picker…"
                            : filesOpenExplorer
                              ? "Opening CWSP Files…"
                              : filesRequestMedia
                                ? "Requesting media permission…"
                                : filesRequestAllFiles
                                  ? "Opening all-files settings…"
                                  : "Reading storage…",
                        { tone: "warn" }
                    );
                    const result = await invokeCwsNative(channel, {
                        stagingRoot: stagingEl?.value || s.shell?.filesStagingRoot || "app",
                        landingMode: landingEl?.value || s.shell?.filesLandingMode || "app",
                        incomingDir: s.shell?.filesIncomingDir || ""
                    });
                    const echo = ((result as any)?.echo ||
                        (result as any)?.envelope?.payload ||
                        {}) as Record<string, unknown>;
                    const err =
                        echo?.error ||
                        (result as any)?.error ||
                        (!(result as any)?.ok &&
                        !echo?.outgoingDir &&
                        !echo?.documentUri &&
                        echo?.runtimeGranted === undefined
                            ? "storage action failed"
                            : "");
                    if (err) {
                        setNote(String(err), { tone: "err" });
                        return;
                    }
                    if (filesPickSaf && echo?.incomingDir) {
                        s.shell = {
                            ...(s.shell || {}),
                            filesIncomingDir: String(echo.incomingDir),
                            filesLandingMode: "saf"
                        };
                        await saveSettings(s);
                        if (landingEl) landingEl.value = "saf";
                        paintSaf(String(echo.incomingDir));
                        setNote("SAF folder saved. Landing mode set to SAF.", { tone: "ok" });
                        return;
                    }
                    if (echo.runtimeGranted !== undefined || echo.allFilesAccess !== undefined) {
                        paintPerm(echo);
                    }
                    if (pathsEl && (echo?.outgoingDir || echo?.incomingAppDir || echo?.readmePath || echo?.note)) {
                        pathsEl.textContent =
                            `Outgoing temp: ${echo.outgoingDir || "?"}\n` +
                            `Incoming temp: ${echo.incomingAppDir || "?"}\n` +
                            `Landing mode: ${echo.landingMode || "?"}` +
                            (echo?.incomingDir ? `\nSAF: ${echo.incomingDir}` : "") +
                            (echo?.note && echo.runtimeGranted === undefined ? `\n${echo.note}` : "");
                    }
                    setNote(
                        filesShareReadme
                            ? "Shared README — open it in another app to see the paths."
                            : filesOpenExplorer
                              ? "Opened document picker — look for CWSP Files (or Files app sidebar)."
                              : filesRequestAllFiles
                                ? "Enable “Allow access to manage all files”, then tap Refresh status."
                                : filesRequestMedia
                                  ? "Media permission dialog finished — see status."
                                  : "Status updated.",
                        { tone: "ok" }
                    );
                } catch (e) {
                    setNote(String((e as Error)?.message || e || "Files storage action failed"), {
                        tone: "err"
                    });
                }
            })();
            return;
        }

        const pwaInstallCurrentBtn = t?.closest?.(
            'button[data-action="pwa-install-current"]'
        ) as HTMLButtonElement | null;
        if (pwaInstallCurrentBtn) {
            // INVARIANT: invoke synchronously inside the click handler to keep transient activation.
            const pending = installCurrentPwa();
            setNote("Opening PWA install prompt…", { tone: "warn" });
            const status = root.querySelector("[data-pwa-status]") as HTMLElement | null;
            void pending.then((result) => {
                if (result.ok) {
                    if (status) {
                        status.textContent =
                            result.outcome === "accepted"
                                ? "PWA install accepted — the app was installed."
                                : "PWA installed / opened.";
                    }
                    setNote("PWA installed or opened.", { tone: "ok" });
                    return;
                }
                if (result.outcome === "aborted") {
                    if (status) status.textContent = "PWA installation cancelled.";
                    setNote("PWA installation cancelled.");
                    return;
                }
                if (status) status.textContent = result.error || "PWA install unavailable.";
                setNote(result.error || "PWA install unavailable in this browser.", { tone: "warn" });
            });
            return;
        }

        const pwaInstallSiblingBtn = t?.closest?.(
            'button[data-action="pwa-install-sibling"]'
        ) as HTMLButtonElement | null;
        if (pwaInstallSiblingBtn) {
            const manifest = String(pwaInstallSiblingBtn.getAttribute("data-pwa-manifest") || "").trim();
            const sku = String(pwaInstallSiblingBtn.getAttribute("data-pwa-sku") || "").trim();
            const openUrl = String(pwaInstallSiblingBtn.getAttribute("data-pwa-open") || "").trim();
            // INVARIANT: invoke synchronously inside the click handler to keep transient activation.
            const pending = installPwaFromManifest(manifest);
            setNote(`Opening ${sku || "PWA"} install prompt…`, { tone: "warn" });
            const status = pwaInstallSiblingBtn
                .closest("[data-pwa-sku-row]")
                ?.querySelector("[data-pwa-family-status]") as HTMLElement | null;
            void pending.then((result) => {
                if (result.ok) {
                    if (status) status.textContent = "Install prompt accepted.";
                    setNote(`${sku || "PWA"}: install prompt accepted.`, { tone: "ok" });
                    return;
                }
                if (result.outcome === "aborted") {
                    if (status) status.textContent = "Installation cancelled.";
                    setNote(`${sku || "PWA"}: installation cancelled.`);
                    return;
                }
                const message = result.error || "PWA install unavailable.";
                if (status) {
                    status.textContent = openUrl ? `${message} Open: ${openUrl}` : message;
                }
                setNote(`${sku || "PWA"}: ${message}`, { tone: "warn" });
            });
            return;
        }

        const pwaCheckBtn = t?.closest?.(
            'button[data-action="pwa-update-check"]'
        ) as HTMLButtonElement | null;
        const pwaApplyBtn = t?.closest?.(
            'button[data-action="pwa-update-apply"]'
        ) as HTMLButtonElement | null;
        const pwaReloadBtn = t?.closest?.(
            'button[data-action="pwa-reload"]'
        ) as HTMLButtonElement | null;
        if (pwaCheckBtn || pwaApplyBtn || pwaReloadBtn) {
            void (async () => {
                const status = root.querySelector("[data-pwa-status]") as HTMLElement | null;
                try {
                    if (pwaReloadBtn) {
                        setNote("Clearing caches and reloading…", { tone: "warn" });
                        if (status) status.textContent = "Clearing caches and reloading…";
                        await forceReloadPwa();
                        return;
                    }
                    if (pwaCheckBtn) {
                        setNote("Checking PWA service worker…", { tone: "warn" });
                        const result = await checkPwaUpdate();
                        if (!result.ok) {
                            if (status) status.textContent = result.error || "Update check failed.";
                            setNote(result.error || "Update check failed.", { tone: "warn" });
                            return;
                        }
                        if (result.updateAvailable) {
                            if (status) {
                                status.textContent = result.waiting
                                    ? "Update ready — tap Update & reload."
                                    : "Update downloading/activating — tap Update & reload.";
                            }
                            setNote("PWA update available.", { tone: "warn" });
                        } else {
                            if (status) status.textContent = result.error || "Already up to date.";
                            setNote("PWA is already up to date.", { tone: "ok" });
                        }
                        return;
                    }
                    setNote("Checking and applying PWA update…", { tone: "warn" });
                    const result = await updateCurrentPwa();
                    if (!result.ok) {
                        if (status) status.textContent = result.error || "Update failed.";
                        setNote(result.error || "Update failed.", { tone: "warn" });
                        return;
                    }
                    if (!result.updateAvailable) {
                        if (status) status.textContent = result.error || "Already up to date.";
                        setNote("PWA is already up to date.", { tone: "ok" });
                        return;
                    }
                    if (status) status.textContent = "Update found — reloading…";
                    setNote("PWA update found — reloading.", { tone: "ok" });
                } catch (error) {
                    setNote(String((error as Error)?.message || error), { tone: "err" });
                }
            })();
            return;
        }

        const pwaSiblingsBtn = t?.closest?.(
            'button[data-action="pwa-update-siblings"]'
        ) as HTMLButtonElement | null;
        if (pwaSiblingsBtn) {
            void (async () => {
                const status = root.querySelector("[data-pwa-siblings-status]") as HTMLElement | null;
                setNote("Updating hosted CWSP PWAs…", { tone: "warn" });
                if (status) status.textContent = "Querying /api/vds/apps…";
                try {
                    const result = await updateSiblingPwasFromApi();
                    if (!result.ok) {
                        if (status) status.textContent = result.error || "Hub API unavailable.";
                        setNote(result.error || "Hub API unavailable.", { tone: "warn" });
                        return;
                    }
                    const summary = result.results
                        .map((row) => `${row.title}: ${row.status}${row.error ? ` (${row.error})` : ""}`)
                        .join(" · ");
                    const updated = result.results.filter((row) => row.status === "updated").length;
                    if (status) status.textContent = summary || "No same-origin CWSP PWAs found.";
                    setNote(
                        updated
                            ? `${updated} hosted PWA${updated === 1 ? "" : "s"} updated — reload the affected app.`
                            : summary || "No same-origin CWSP PWAs found.",
                        { tone: updated ? "ok" : "warn" }
                    );
                } catch (error) {
                    setNote(String((error as Error)?.message || error), { tone: "err" });
                }
            })();
            return;
        }

        const crxInstallBtn = t?.closest?.(
            'button[data-action="crx-install"]'
        ) as HTMLButtonElement | null;
        if (crxInstallBtn) {
            const srcEl = root.querySelector('[data-field="shell.apkUpdateSource"]') as HTMLSelectElement | null;
            const endpointEl = root.querySelector('[data-field="core.endpointUrl"]') as HTMLInputElement | null;
            const source = String(srcEl?.value || "wan").trim();
            const endpointUrl = String(endpointEl?.value || "").trim();
            const base = resolveApkUpdateBase(source, endpointUrl);
            if (!base) {
                setNote("Download source is not allowlisted or empty.", { tone: "err" });
                return;
            }
            const url = crxDownloadUrl(base);
            setNote(`Opening CRX install/update from ${base}… Use Download ZIP if Chrome blocks it.`, { tone: "ok" });
            try {
                globalThis.location?.assign?.(url);
            } catch {
                setNote(`Open ${url} in Chrome to install the extension.`, { tone: "warn" });
            }
            return;
        }

        const crxCheckBtn = t?.closest?.(
            'button[data-action="crx-check"]'
        ) as HTMLButtonElement | null;
        if (crxCheckBtn) {
            const srcEl = root.querySelector('[data-field="shell.apkUpdateSource"]') as HTMLSelectElement | null;
            const endpointEl = root.querySelector('[data-field="core.endpointUrl"]') as HTMLInputElement | null;
            const base = resolveApkUpdateBase(
                String(srcEl?.value || "wan").trim(),
                String(endpointEl?.value || "").trim()
            );
            if (!base) {
                setNote("Download source is not allowlisted or empty.", { tone: "err" });
                return;
            }
            const status =
                (crxCheckBtn.closest("[data-pwa-sku-row]")?.querySelector("[data-crx-status]") as HTMLElement | null) ||
                (root.querySelector("[data-crx-status]") as HTMLElement | null);
            void (async () => {
                setNote("Checking gateway CRX release…", { tone: "warn" });
                if (status) status.textContent = "Checking CRX release…";
                try {
                    const remote = await fetchCrxReleaseManifest(base);
                    const remoteVersion = String(remote.version || "").trim() || "?";
                    const extId = String(remote.extensionId || "").trim();
                    let installed = "";
                    try {
                        const g = globalThis as {
                            chrome?: { runtime?: { getManifest?: () => { version?: string } } };
                        };
                        installed = String(g.chrome?.runtime?.getManifest?.()?.version || "").trim();
                    } catch {
                        /* web page cannot read extension version */
                    }
                    const cmp = installed ? compareApkVersionName(remoteVersion, installed) : 0;
                    const state = !installed
                        ? "installed version not visible on web page"
                        : cmp > 0
                          ? `update available: installed ${installed} → gateway ${remoteVersion}`
                          : `current: installed ${installed} · gateway ${remoteVersion}`;
                    const text = `Gateway CRX ${remoteVersion}${extId ? ` · id ${extId}` : ""} · ${state}`;
                    if (status) status.textContent = text;
                    setNote(text, { tone: installed && cmp > 0 ? "warn" : "ok" });
                } catch (error) {
                    const message = String((error as Error)?.message || error || "CRX check failed.");
                    if (status) status.textContent = message;
                    setNote(message, { tone: "err" });
                }
            })();
            return;
        }

        const crxDownloadBtn = t?.closest?.(
            'button[data-action="crx-download"]'
        ) as HTMLButtonElement | null;
        if (crxDownloadBtn) {
            const srcEl = root.querySelector('[data-field="shell.apkUpdateSource"]') as HTMLSelectElement | null;
            const endpointEl = root.querySelector('[data-field="core.endpointUrl"]') as HTMLInputElement | null;
            const base = resolveApkUpdateBase(
                String(srcEl?.value || "wan").trim(),
                String(endpointEl?.value || "").trim()
            );
            if (!base) {
                setNote("Download source is not allowlisted or empty.", { tone: "err" });
                return;
            }
            const url = crxDownloadUrl(base);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = "cwsp.crx";
            anchor.rel = "noopener";
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            setNote(`Downloading cwsp.crx from ${base}…`, { tone: "ok" });
            return;
        }

        const crxZipBtn = t?.closest?.(
            'button[data-action="crx-download-zip"]'
        ) as HTMLButtonElement | null;
        if (crxZipBtn) {
            const srcEl = root.querySelector('[data-field="shell.apkUpdateSource"]') as HTMLSelectElement | null;
            const endpointEl = root.querySelector('[data-field="core.endpointUrl"]') as HTMLInputElement | null;
            const base = resolveApkUpdateBase(
                String(srcEl?.value || "wan").trim(),
                String(endpointEl?.value || "").trim()
            );
            if (!base) {
                setNote("Download source is not allowlisted or empty.", { tone: "err" });
                return;
            }
            const url = crxZipDownloadUrl(base);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = "cwsp-crx.zip";
            anchor.rel = "noopener";
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            setNote(`Downloading CRX ZIP fallback from ${base}…`, { tone: "ok" });
            return;
        }

        const crxCopyBtn = t?.closest?.(
            'button[data-action="crx-copy-url"]'
        ) as HTMLButtonElement | null;
        if (crxCopyBtn) {
            const srcEl = root.querySelector('[data-field="shell.apkUpdateSource"]') as HTMLSelectElement | null;
            const endpointEl = root.querySelector('[data-field="core.endpointUrl"]') as HTMLInputElement | null;
            const base = resolveApkUpdateBase(
                String(srcEl?.value || "wan").trim(),
                String(endpointEl?.value || "").trim()
            );
            if (!base) {
                setNote("Download source is not allowlisted or empty.", { tone: "err" });
                return;
            }
            const url = crxDownloadUrl(base);
            void navigator.clipboard?.writeText?.(url).then(
                () => setNote(`CRX link copied: ${url}`, { tone: "ok" }),
                () => setNote(`Copy failed — CRX link: ${url}`, { tone: "warn" })
            );
            return;
        }

        const apkCheckBtn = t?.closest?.('button[data-action="apk-update-check"]') as HTMLButtonElement | null;
        const apkInstallBtn = t?.closest?.('button[data-action="apk-update-install"]') as HTMLButtonElement | null;
        if (apkCheckBtn || apkInstallBtn) {
            const clicked = (apkInstallBtn || apkCheckBtn) as HTMLElement;
            const target = apkUpdateTarget(clicked);
            const versionEl = root.querySelector("[data-apk-local-version]") as HTMLElement | null;
            const rowHint = clicked
                .closest("[data-apk-sku-row]")
                ?.querySelector("[data-apk-local-version]") as HTMLElement | null;
            const hint = rowHint || versionEl;
            const native = isCapacitorNative();

            if (!native) {
                const readBridgeNow = () => {
                    const srcEl = root.querySelector(
                        '[data-field="shell.apkUpdateSource"]'
                    ) as HTMLSelectElement | null;
                    const endpointEl = root.querySelector(
                        '[data-field="core.endpointUrl"]'
                    ) as HTMLInputElement | null;
                    const tokenEl = root.querySelector(
                        '[data-field="core.ecosystemToken"]'
                    ) as HTMLInputElement | null;
                    const source = String(srcEl?.value || "wan").trim();
                    const endpointUrl = String(endpointEl?.value || "").trim();
                    const token =
                        String(tokenEl?.value || "").trim() || resolveEcosystemToken(latestSettings);
                    return { source, endpointUrl, token, base: resolveApkUpdateBase(source, endpointUrl) };
                };
                const current = readBridgeNow();
                const base = current.base;
                if (!base) {
                    setNote("Download source is not allowlisted or empty.", { tone: "err" });
                    return;
                }
                if (apkInstallBtn && !apkTokenRequiredForSku(target.sku)) {
                    // Trigger public APK download synchronously in the click handler.
                    const url = apkDownloadUrlForSku(target.sku, base);
                    if (!url) {
                        setNote(`No APK download URL for ${target.sku}.`, { tone: "err" });
                        return;
                    }
                    const anchor = document.createElement("a");
                    anchor.href = url;
                    anchor.download = target.apkName || `${target.sku}.apk`;
                    anchor.rel = "noopener";
                    document.body.appendChild(anchor);
                    anchor.click();
                    anchor.remove();
                    setNote("APK download started — open it on Android to install or update.", { tone: "ok" });
                    return;
                }
                void (async () => {
                    setNote(apkInstallBtn ? "Downloading APK…" : "Checking for update…", { tone: "warn" });
                    try {
                        const s = await loadSettingsForView();
                        latestSettings = s;
                        const token = current.token || resolveEcosystemToken(s);
                        const endpointUrl = current.endpointUrl || String(s.core?.endpointUrl || "").trim();
                        const resolvedBase = resolveApkUpdateBase(current.source, endpointUrl) || base;
                        if (apkInstallBtn) {
                            const url = apkDownloadUrlForSku(target.sku, resolvedBase);
                            if (!url) throw new Error(`No APK download URL for ${target.sku}.`);
                            if (!token) throw new Error(`Ecosystem token required for ${target.sku} APK download.`);
                            const response = await fetch(url, {
                                method: "GET",
                                cache: "no-store",
                                credentials: "omit",
                                headers: { "X-API-Key": token, Accept: "application/octet-stream" }
                            });
                            if (!response.ok) {
                                throw new Error(
                                    response.status === 401 || response.status === 403
                                        ? `Ecosystem token rejected (HTTP ${response.status}) for ${target.sku} APK.`
                                        : `HTTP ${response.status} downloading APK`
                                );
                            }
                            const blob = await response.blob();
                            const blobUrl = URL.createObjectURL(blob);
                            const anchor = document.createElement("a");
                            anchor.href = blobUrl;
                            anchor.download = target.apkName || `${target.sku}.apk`;
                            anchor.rel = "noopener";
                            document.body.appendChild(anchor);
                            anchor.click();
                            anchor.remove();
                            globalThis.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
                            setNote("APK download started — open it on Android to install or update.", { tone: "ok" });
                            return;
                        }
                        if (apkTokenRequiredForSku(target.sku) && !token) {
                            throw new Error(`Ecosystem token required for ${target.sku} APK check.`);
                        }
                        setNote("Checking gateway APK manifest…", { tone: "warn" });
                        const remote = await fetchApkReleaseManifest(target.sku, resolvedBase, token);
                        const remoteCode = apkVersionCode(remote.versionCode);
                        const remoteName = String(remote.versionName || "").trim();
                        if (hint) {
                            paintApkVersion(hint, {
                                browser: true,
                                remoteVersionName: remoteName,
                                remoteVersionCode: remoteCode,
                                baseUrl: resolvedBase,
                                source: current.source
                            });
                        }
                        setNote(
                            `${target.sku}: gateway ${remoteName || "?"} (${remoteCode ?? "?"}) · ${target.manifest}`,
                            { tone: "ok" }
                        );
                    } catch (e) {
                        setNote(String((e as Error)?.message || e), { tone: "err" });
                    }
                })();
                return;
            }

            const channel = apkInstallBtn ? "app:update:install" : "app:update:check";
            void (async () => {
                setNote(apkInstallBtn ? "Downloading APK…" : "Checking for update…", { tone: "warn" });
                try {
                    const s = await loadSettingsForView();
                    latestSettings = s;
                    const { srcEl, endpointEl, tokenEl, insecureEl } = apkBridgeFields();
                    const source = resolveApkUpdateSource(s);
                    const endpointUrl = (endpointEl?.value || s.core?.endpointUrl || "").trim();
                    const token =
                        (tokenEl?.value || "").trim() || resolveEcosystemToken(s);
                    const allowInsecureTls =
                        insecureEl?.checked ?? Boolean((s.core as { allowInsecureTls?: boolean })?.allowInsecureTls);
                    const { invokeCwsNative } = await import("com/routing/native/cws-bridge");
                    const result = await invokeCwsNative(channel, {
                        ...target,
                        source,
                        endpointUrl,
                        token,
                        ecosystemToken: token,
                        allowInsecureTls
                    });
                    const echo = (result as any)?.echo || (result as any)?.envelope?.payload || {};
                    const err =
                        echo?.error ||
                        (result as any)?.error ||
                        (!(result as any)?.ok && !(result as any)?.echo ? "update failed" : "");
                    if (err) {
                        setNote(String(err), { tone: "err" });
                        return;
                    }
                    if (hint && (echo?.localVersionCode != null || echo?.localVersionName || echo?.versionName)) {
                        paintApkVersion(hint, echo, result);
                    }
                    if (apkInstallBtn) {
                        setNote(
                            echo?.launchedInstaller
                                ? "Installer launched — confirm on the system prompt."
                                : "Install request sent.",
                            { tone: "ok" }
                        );
                        return;
                    }
                    const local = apkVersionCode(echo?.localVersionCode);
                    const remote = apkVersionCode(echo?.remoteVersionCode);
                    const localName = String(echo?.localVersionName || "").trim();
                    const remoteName = String(echo?.remoteVersionName || "").trim();
                    const avail =
                        echo?.updateAvailable === true ||
                        (result as { updateAvailable?: boolean })?.updateAvailable === true ||
                        (remote != null && local != null && remote > local) ||
                        compareApkVersionName(remoteName, localName) > 0;
                    const sigOk = echo?.signatureCompatible !== false;
                    const installed = echo?.installed === true;
                    const reason = String(echo?.reason || "");
                    if (!sigOk) {
                        setNote(
                            `Signature mismatch — remote APK not signed like this install (local ${local ?? "?"}, remote ${remote ?? "?"}).`,
                            { tone: "err" }
                        );
                        return;
                    }
                    if (!installed) {
                        setNote(
                            `${target.sku}: not installed — remote ${remote ?? "?"} (${remoteName || "?"}). Download & install to sideload.`,
                            { tone: "warn" }
                        );
                        return;
                    }
                    if (reason === "gateway-older" || (remote != null && local != null && remote < local && !avail)) {
                        setNote(
                            `${target.sku}: gateway older (local ${localName || "?"} ${local}, remote ${remoteName || "?"} ${remote}). Publish the newer APK.`,
                            { tone: "warn" }
                        );
                        return;
                    }
                    if (local == null && remote == null) {
                        setNote(`${target.sku}: native echo missing versions — try Check again.`, {
                            tone: "err"
                        });
                        return;
                    }
                    setNote(
                        avail
                            ? `${target.sku}: update available ${localName || local} → ${remoteName || remote} (${local ?? "?"} → ${remote ?? "?"}).`
                            : `${target.sku}: current (local ${localName || "?"} ${local ?? "?"}, remote ${remoteName || "?"} ${remote ?? "?"}) — Download & install will sideload.`,
                        { tone: avail ? "warn" : "ok" }
                    );
                } catch (e) {
                    setNote(String((e as Error)?.message || e), { tone: "err" });
                }
            })();
            return;
        }

        const btn = t?.closest?.('button[data-action="save"]') as HTMLButtonElement | null;
        if (!btn) return;

        void (async () => {
            setNote("Saving…", { tone: "warn" });
            const current = await loadSettings();
            let parsedMarkdownExtensions: any[] = current.appearance?.markdown?.extensions || [];
            const rawExtensions = hasPanel("markdown") ? (markdownExtensions?.value?.trim() || "") : "";
            if (rawExtensions) {
                try {
                    const parsed = JSON.parse(rawExtensions);
                    if (!Array.isArray(parsed)) throw new Error("Markdown extensions JSON must be an array.");
                    parsedMarkdownExtensions = parsed;
                } catch (error) {
                    switchSettingsTab("markdown");
                    setNote((error as Error)?.message || "Invalid Markdown extensions JSON.");
                    return;
                }
            }

            const next: AppSettings = {
                ...(current as AppSettings),
                ai: hasPanel("ai")
                    ? (() => {
                          const nextAi = {
                              ...(current.ai || {}),
                              baseUrl: apiUrl?.value?.trim?.() || "",
                              apiKey: apiKey?.value?.trim?.() || "",
                              model: (model?.value || "gpt-6-luna") as any,
                              customModel: model?.value === "custom" ? (customModel?.value?.trim?.() || "") : "",
                              defaultReasoningEffort: (defaultReasoningEffort?.value as any) || "medium",
                              defaultVerbosity: (defaultVerbosity?.value as any) || "medium",
                              maxOutputTokens: parseNumberOrDefault(maxOutputTokens?.value, 400000),
                              contextTruncation: (contextTruncation?.value as any) || "disabled",
                              promptCacheRetention: (promptCacheRetention?.value as any) || "in-memory",
                              maxToolCalls: parseNumberOrDefault(maxToolCalls?.value, 8),
                              parallelToolCalls: (parallelToolCalls?.checked ?? true) !== false,
                              requestTimeout: {
                                  low: parseNumberOrDefault(requestTimeoutLow?.value, 60000),
                                  medium: parseNumberOrDefault(requestTimeoutMedium?.value, 300000),
                                  high: parseNumberOrDefault(requestTimeoutHigh?.value, 900000),
                              },
                              maxRetries: parseNumberOrDefault(maxRetries?.value, 2),
                              responseLanguage: (responseLanguage?.value as any) || "auto",
                              translateResults: Boolean(translateResults?.checked),
                              generateSvgGraphics: Boolean(generateSvgGraphics?.checked),
                              mcp: hasPanel("mcp") ? collectMcpConfigurations(mcpSection) : (current.ai?.mcp || []),
                              customInstructions: current.ai?.customInstructions || [],
                              activeInstructionId: current.ai?.activeInstructionId || "",
                              processIngress: current.ai?.processIngress,
                          };
                          delete nextAi.shareTargetMode;
                          delete nextAi.autoProcessShared;
                          return nextAi;
                      })()
                    : (current.ai || {}),
                speech: hasPanel("ai")
                    ? { language: (speechLanguage?.value as any) || "en-US" }
                    : (current.speech || {}),
                core: hasPanel("server")
                    ? {
                          ...current.core,
                          ntpEnabled: readCheckboxValue(ntpEnabled, Boolean(current.core?.ntpEnabled)),
                          mode: (readTrimmedControlValue(coreMode, (current.core?.mode || "native") as string) || "native") as CoreMode,
                          endpointUrl: readTrimmedControlValue(coreEndpointUrl, current.core?.endpointUrl || ""),
                          userId: readTrimmedControlValue(coreUserId, current.core?.userId || ""),
                          ecosystemToken: (() => {
                              const eco =
                                  readTrimmedControlValue(
                                      coreEcosystemToken,
                                      current.core?.ecosystemToken ||
                                          current.core?.userKey ||
                                          current.core?.socket?.accessToken ||
                                          ""
                                  ) ||
                                  readTrimmedControlValue(coreUserKey, current.core?.userKey || "") ||
                                  readTrimmedControlValue(
                                      coreSocketAccessToken,
                                      current.core?.socket?.accessToken || current.core?.socket?.airpadAuthToken || ""
                                  );
                              return eco;
                          })(),
                          userKey: (() => {
                              const eco =
                                  readTrimmedControlValue(
                                      coreEcosystemToken,
                                      current.core?.ecosystemToken ||
                                          current.core?.userKey ||
                                          current.core?.socket?.accessToken ||
                                          ""
                                  ) ||
                                  readTrimmedControlValue(coreUserKey, current.core?.userKey || "") ||
                                  readTrimmedControlValue(
                                      coreSocketAccessToken,
                                      current.core?.socket?.accessToken || current.core?.socket?.airpadAuthToken || ""
                                  );
                              return eco;
                          })(),
                          encrypt: readCheckboxValue(coreEncrypt, Boolean(current.core?.encrypt)),
                          preferBackendSync: readCheckboxValue(corePreferBackendSync, (current.core?.preferBackendSync ?? true) !== false),
                          appClientId: readTrimmedControlValue(coreAppClientId, current.core?.appClientId || ""),
                          allowInsecureTls: readCheckboxValue(coreAllowInsecureTls, Boolean(current.core?.allowInsecureTls)),
                          useCoreIdentityForAirPad: true,
                          socket: (() => {
                              const prev = { ...(current.core?.socket || {}) };
                              delete (prev as { airpadAuthToken?: string }).airpadAuthToken;
                              const eco =
                                  readTrimmedControlValue(
                                      coreEcosystemToken,
                                      current.core?.ecosystemToken ||
                                          current.core?.userKey ||
                                          current.core?.socket?.accessToken ||
                                          ""
                                  ) ||
                                  readTrimmedControlValue(coreUserKey, current.core?.userKey || "") ||
                                  readTrimmedControlValue(
                                      coreSocketAccessToken,
                                      current.core?.socket?.accessToken || current.core?.socket?.airpadAuthToken || ""
                                  );
                              return {
                                  ...prev,
                                  accessToken: eco,
                                  routeTarget: readTrimmedControlValue(coreSocketRouteTarget, current.core?.socket?.routeTarget || ""),
                                  selfId: "",
                                  clientAccessToken: readTrimmedControlValue(
                                      coreSocketClientAccessToken,
                                      current.core?.socket?.clientAccessToken || ""
                                  ),
                                  allowAccessTokenWithoutUserKey: readCheckboxValue(
                                      coreSocketAllowAccessWithoutUserKey,
                                      Boolean(current.core?.socket?.allowAccessTokenWithoutUserKey)
                                  ),
                              };
                          })(),
                          admin: {
                              ...(current.core?.admin || {}),
                              httpsOrigin: readTrimmedControlValue(coreAdminHttps, current.core?.admin?.httpsOrigin || ""),
                              httpOrigin: readTrimmedControlValue(coreAdminHttp, current.core?.admin?.httpOrigin || ""),
                              path: readTrimmedControlValue(coreAdminPath, current.core?.admin?.path || "/") || "/",
                          },
                          ops: {
                              ...(current.core?.ops || {}),
                              allowUnencrypted: readCheckboxValue(coreOpsAllowUnencrypted, Boolean(current.core?.ops?.allowUnencrypted)),
                          },
                      }
                    : { ...(current.core || {}) },
                shell: hasPanel("server")
                    ? {
                          ...(current.shell || {}),
                          maintainHubSocketConnection: readCheckboxValue(shellMaintainHubSocket, Boolean(current.shell?.maintainHubSocketConnection)),
                          clipboardBroadcastTargets: readTrimmedControlValue(
                              shellClipboardBroadcastTargets,
                              current.shell?.clipboardBroadcastTargets || ""
                          ),
                          pushLocalClipboardToLan: readCheckboxValue(
                              shellPushLocalClipboard,
                              Boolean(current.shell?.pushLocalClipboardToLan)
                          ),
                          clipboardPushIntervalMs: (() => {
                              const raw = shellClipboardPushIntervalMs?.value;
                              const n = parseNumberOrDefault(raw, current.shell?.clipboardPushIntervalMs ?? 2000);
                              return Math.min(60000, Math.max(800, Math.round(n)));
                          })(),
                          enableRemoteClipboardBridge: readCheckboxValue(shellClipboard, (current.shell?.enableRemoteClipboardBridge ?? true) !== false),
                          acceptInboundClipboardData: readCheckboxValue(
                              shellAcceptInboundClipboard,
                              (current.shell?.acceptInboundClipboardData ?? true) !== false
                          ),
                          clipboardInboundAllowIds: readTrimmedControlValue(
                              shellClipboardInboundAllowIds,
                              current.shell?.clipboardInboundAllowIds || ""
                          ),
                          accessTokenBypassesClipboardAllowlist: readCheckboxValue(
                              shellAccessTokenBypassClipboardAllow,
                              Boolean(current.shell?.accessTokenBypassesClipboardAllowlist)
                          ),
                          clipboardShareDestinationIds: readTrimmedControlValue(
                              shellClipboardShareDestIds,
                              current.shell?.clipboardShareDestinationIds || ""
                          ),
                          applyRemoteClipboardToDevice: readCheckboxValue(shellApplyRemoteDevice, (current.shell?.applyRemoteClipboardToDevice ?? true) !== false),
                          acceptContactsBridgeData: readCheckboxValue(
                              shellAcceptContactsBridge,
                              Boolean(current.shell?.acceptContactsBridgeData)
                          ),
                          // WHY: Capacitor never uses device SMS — keep settings valid without SMS perms.
                          acceptSmsBridgeData: isCapacitorNative()
                              ? false
                              : readCheckboxValue(shellAcceptSmsBridge, Boolean(current.shell?.acceptSmsBridgeData)),
                          enableNativeSms: isCapacitorNative()
                              ? false
                              : readCheckboxValue(shellSms, (current.shell?.enableNativeSms ?? false) === true),
                          enableNativeContacts: readCheckboxValue(shellContacts, (current.shell?.enableNativeContacts ?? true) !== false),
                      }
                    : { ...(current.shell || {}) },
                appearance:
                    hasPanel("appearance") || hasPanel("markdown")
                        ? {
                              theme: (theme?.value as any) || "auto",
                              fontSize: (fontSize?.value as any) || "medium",
                              color: readAppearanceColor(root),
                              colorSource: readAppearanceColorSource(root),
                              markdown: {
                                  preset: (markdownPreset?.value as any) || "default",
                                  fontFamily: (markdownFontFamily?.value as any) || "system",
                                  fontSizePx: parseNumberOrDefault(markdownFontSizePx?.value, 16),
                                  lineHeight: parseFloatInRange(markdownLineHeight?.value, 1.7, 1.1, 2.2),
                                  contentMaxWidthPx: parseNumberOrDefault(markdownContentMaxWidthPx?.value, 860),
                                  printScale: parseFloatInRange(markdownPrintScale?.value, 1, 0.5, 1.5),
                                  page: {
                                      size: (markdownPageSize?.value as any) || "auto",
                                      orientation: (markdownPageOrientation?.value as any) || "portrait",
                                      marginMm: parseNumberOrDefault(markdownPageMarginMm?.value, 12),
                                  },
                                  modules: {
                                      typography: (markdownModuleTypography?.checked ?? true) !== false,
                                      lists: (markdownModuleLists?.checked ?? true) !== false,
                                      tables: (markdownModuleTables?.checked ?? true) !== false,
                                      codeBlocks: (markdownModuleCodeBlocks?.checked ?? true) !== false,
                                      blockquotes: (markdownModuleBlockquotes?.checked ?? true) !== false,
                                      media: (markdownModuleMedia?.checked ?? true) !== false,
                                      printBreaks: (markdownModulePrintBreaks?.checked ?? true) !== false,
                                  },
                                  plugins: {
                                      smartTypography: Boolean(markdownPluginSmartTypography?.checked),
                                      softBreaksAsBr: Boolean(markdownPluginSoftBreaks?.checked),
                                      externalLinksNewTab: (markdownPluginExternalLinks?.checked ?? true) !== false
                                  },
                                  customCss: markdownCustomCss?.value || "",
                                  printCss: markdownPrintCss?.value || "",
                                  extensions: parsedMarkdownExtensions || []
                              }
                          }
                        : (current.appearance || {}),
            };
            // Fold contributed panels (reader/workcenter/airpad/extensions) into
            // the settings object before persisting.
            collectContributions(root, next as AppSettings, contributionCtx);
            await resolveCwspSettingsBeforeSave(next as AppSettings);
            const settingsToSave = next as AppSettings;
            const onNative =
                contributionCtx.surface === "capacitor" || contributionCtx.surface === "native";
            // WHY: Do not block Android permission dialogs on IDB write + native settings:patch.
            const permPromise = onNative
                ? requestCapacitorSettingsPermissionsAfterSave(settingsToSave).catch((e) => {
                      console.warn("[Settings] native permission flow failed:", e);
                      return { lines: [] as string[], results: [] };
                  })
                : Promise.resolve({ lines: [] as string[], results: [] });

            const saved = await saveSettings(settingsToSave);
            if (!saved) {
                setNote("Settings save returned no data.", { tone: "err" });
                return;
            }
            // WHY: push the same blob through settings:patch when a sync arm is registered
            // (gateway BFF / webnative control) so reload prefills from backend.
            let publicControlSpa = false;
            try {
                publicControlSpa =
                    String(document.documentElement?.dataset?.cwspSurface || "").toLowerCase() ===
                        "cwsp-control" ||
                    /^(www\.)?cwsp\.u2re\.space$/i.test(String(location.hostname || ""));
            } catch {
                publicControlSpa = false;
            }
            try {
                // WHY: Android phone Chrome → Capacitor Control needs a live X-Control-Session.
                // Without pair, old builds reported a fake "Node sync failed".
                if (publicControlSpa) {
                    const ensure = (
                        globalThis as {
                            __CWSP_ENSURE_CONTROL_FOR_SAVE__?: () => Promise<{
                                ok: boolean;
                                error?: string;
                            }>;
                        }
                    ).__CWSP_ENSURE_CONTROL_FOR_SAVE__;
                    if (typeof ensure === "function") {
                        const ready = await ensure();
                        if (!ready?.ok) {
                            noteSettingsControlSync(false, ready?.error || "Control not paired");
                            setNote(
                                ready?.error ||
                                    "Pair phone Control (token + code + Accept) before Save",
                                { tone: "warn" }
                            );
                            return;
                        }
                    }
                }
                await persistContributionsViaSync(root, saved, contributionCtx);
                // WHY: public SPA SoT is the Control arm (Capacitor Java / Neutralino), not Node push.
                if (publicControlSpa) {
                    const live = Boolean(
                        (globalThis as { __CWSP_CONTROL_BRIDGE_LIVE__?: boolean })
                            .__CWSP_CONTROL_BRIDGE_LIVE__
                    );
                    if (live) noteSettingsControlSync(true);
                }
            } catch (e) {
                console.warn("[Settings] backend settings:patch failed:", e);
                const msg = e instanceof Error ? e.message : String(e);
                if (publicControlSpa) noteSettingsControlSync(false, msg);
                // WHY: CRX Control 401 opens pairing modal inside the arm; surface cancel/fail here.
                if (/pairing|unauthorized|401|403|Control/i.test(msg)) {
                    setNote(msg, { tone: "warn" });
                    return;
                }
            }
            applyContributions(root, saved, contributionCtx);

            const report = getLastSettingsSaveReport();
            const permReport = await permPromise;
            const permLines = permReport.lines;
            const permDenied = permReport.results.some((r) => r.granted === false);

            void import("shared/transport/hub-socket-boot").then(async (m) => {
                // WHY: public Control SPA saves via paired Control arm only — never browser /ws
                // to cwsp.u2re.space (SPA is not a hub).
                if (publicControlSpa) {
                    try {
                        const live = Boolean(
                            (globalThis as { __CWSP_CONTROL_BRIDGE_LIVE__?: boolean })
                                .__CWSP_CONTROL_BRIDGE_LIVE__
                        );
                        if (!live) {
                            console.warn(
                                "[Settings] Control not paired — settings saved locally only; pair to push to device"
                            );
                        }
                    } catch {
                        /* ignore */
                    }
                    return;
                }
                // WHY: Neutralino Node clipboard-hub owns /ws — never reconnect browser WebSocket.
                if (typeof m.nodeClipboardHubOwnsExclusiveWebsocket === "function"
                    && m.nodeClipboardHubOwnsExclusiveWebsocket()) {
                    try {
                        const g = globalThis as unknown as {
                            __WEBNATIVE_AUTH__?: {
                                port?: number;
                                key?: string;
                                host?: string;
                            };
                            __NEUTRALINO_AUTH__?: {
                                port?: number;
                                key?: string;
                                host?: string;
                            };
                            __CWS_NODE_CLIPBOARD_HUB__?: boolean;
                        };
                        // Capacitor Control API has no clipboard-hub — skip (was spamming 404/CORS).
                        if (g.__CWS_NODE_CLIPBOARD_HUB__ === false) return;
                        const auth = g.__WEBNATIVE_AUTH__ || g.__NEUTRALINO_AUTH__;
                        const port = Number(auth?.port) || 29110;
                        const host = String(auth?.host || "127.0.0.1").trim() || "127.0.0.1";
                        if (port === 8434 && host !== "127.0.0.1" && host !== "localhost") return;
                        if (port !== 29110) return;
                        const key = String(auth?.key || "cwsp-neutralino-local");
                        const core = saved.core;
                        const token = String(
                            core?.ecosystemToken || core?.userKey || core?.socket?.accessToken || ""
                        ).trim();
                        const body: Record<string, string | boolean> = {};
                        if (core?.endpointUrl) body.remoteHost = String(core.endpointUrl).trim();
                        if (token) {
                            body.accessToken = token;
                            body.clientToken = token;
                        }
                        if (core?.userId) body.clientId = String(core.userId).trim();
                        // WHY: intentional Save — force hub reload even if values match (user request).
                        body.force = true;
                        await fetch(`http://${host}:${port}/service/clipboard-hub`, {
                            method: "POST",
                            headers: {
                                "Content-Type": "application/json",
                                "X-API-Key": key
                            },
                            body: JSON.stringify(body),
                            cache: "no-store"
                        });
                    } catch (e) {
                        console.warn("[Settings] Node clipboard-hub reload skipped", e);
                    }
                    return;
                }
                // WHY: Capacitor Java CwspBridgeService owns /ws — reconnect native, not WebView.
                if (typeof m.nativeShellOwnsExclusiveHubWebsocket === "function"
                    && m.nativeShellOwnsExclusiveHubWebsocket()) {
                    try {
                        const { invokeCwsNative } = await import("com/routing/native/cws-bridge");
                        await invokeCwsNative("runtime:reload-settings", {});
                    } catch (e) {
                        console.warn("[Settings] Java /ws reload skipped", e);
                    }
                    return;
                }
                await m.applyHubSocketFromSettings(saved);
                // WHY: identity must re-handshake on PWA only.
                void import("shared/transport/websocket").then((ws) => {
                    if (typeof ws.reconnectTransportAfterLifecycleResume === "function") {
                        ws.reconnectTransportAfterLifecycleResume("settings-save");
                    }
                }).catch(() => undefined);
            });
            applyTheme(saved);
            opts.onTheme?.((saved.appearance?.theme as any) || "auto");

            const parts: string[] = ["Saved locally"];
            if (report.nativeSynced === true) {
                parts.push("synced to Android");
            } else if (report.nativeSynced === false && !permDenied) {
                // WHY: Local IDB + permissions OK — avoid red footer when native patch is best-effort.
                console.warn("[Settings] native settings patch:", report.nativeError || "not confirmed");
            } else if (report.nativeSynced === false) {
                parts.push(`native sync failed${report.nativeError ? `: ${report.nativeError}` : ""}`);
            }
            const controlVia = (() => {
                try {
                    return String(
                        (globalThis as { __CWSP_CONTROL_VIA__?: string }).__CWSP_CONTROL_VIA__ || ""
                    );
                } catch {
                    return "";
                }
            })();
            const controlLabel =
                controlVia === "android"
                    ? "phone Control (Capacitor)"
                    : controlVia === "neutralino"
                      ? "desk Control (Neutralino)"
                      : publicControlSpa
                        ? "Control"
                        : "desk Control";
            if (report.webnativeSynced === true) {
                parts.push(`synced to ${controlLabel}`);
            } else if (report.webnativeSynced === false) {
                parts.push(
                    `${controlLabel} sync failed${
                        report.webnativeError ? `: ${report.webnativeError}` : ""
                    }`
                );
            }
            if (permLines.length) parts.push(...permLines);

            let tone: "ok" | "warn" | "err" = "ok";
            if (permDenied || report.webnativeSynced === false) tone = "warn";
            setNote(parts.join(" · "), { tone });
        })().catch((err) => setNote(String(err), { tone: "err" }));
    });

    if (opts.isExtension) {
        if (extSection) extSection.hidden = false;
        if (extTab) extTab.hidden = false;
        const extNote = H`<div class="ext-note">Extension mode: settings are stored in <code>chrome.storage.local</code>.</div>` as HTMLElement;
        
        const hasFooter = root.querySelector(".settings-screen__footer");
        if (hasFooter) {
            hasFooter?.insertAdjacentElement?.("beforebegin", extNote);
        } else {
            root.append(extNote);
        }
    }

    const initialTab = resolveInitialTab(opts.initialTab);
    switchSettingsTab(initialTab);
    if (!root.querySelector(`.settings-screen__body > [data-tab-panel="${initialTab}"]:not([hidden])`)) {
        const firstPanel = root.querySelector<HTMLElement>(".settings-screen__body > [data-tab-panel]");
        if (firstPanel) switchSettingsTab(firstPanel.getAttribute("data-tab-panel") || initialTab);
    }
    syncCustomModelVisibility();

    const panelCount = root.querySelectorAll(".settings-screen__body > [data-tab-panel]").length;
    const tabCount = root.querySelectorAll('[data-action="switch-settings-tab"][data-tab]').length;
    try {
        const dbg = (globalThis as { __CWSP_FRONTEND_DEBUG__?: { log: (...a: unknown[]) => void } })
            .__CWSP_FRONTEND_DEBUG__;
        dbg?.log(
            "settings-view",
            "info",
            `mounted profile=${settingsProfile} surface=${contributionCtx.surface} tabs=${tabCount} panels=${panelCount} active=${root.querySelector("[data-settings-tabs]")?.getAttribute("data-active-tab")}`
        );
    } catch {
        /* ignore */
    }
    if (panelCount === 0) {
        const empty = document.createElement("section");
        empty.className = "card settings-tab-panel";
        empty.setAttribute("data-tab-panel", "cwsp");
        empty.innerHTML =
            "<h3>CWSP</h3><p class=\"field-hint\">Settings panels failed to mount. Check logcat tag CwspWebView or __CWSP_FRONTEND_DEBUG__.tail().</p>";
        root.querySelector(".settings-screen__body")?.appendChild(empty);
        switchSettingsTab("cwsp");
    }

    root.addEventListener("cwsp-settings-resync", () => {
        attachSettingsInlineStylesWhenConnected(root);
        highlightCodeFields(root);
        switchSettingsTab(root.querySelector("[data-settings-tabs]")?.getAttribute("data-active-tab") || initialTab);
    });

    cachedSettingsViewRoot = root;
    return root;
};
