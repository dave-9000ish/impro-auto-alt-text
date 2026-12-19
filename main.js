const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  VirtualEl,
  fetch,
  requestFetchPermission,
} = require("@impro.social/impro-plugin");

const ALT_ACTIONS = "image-alt-text-dialog:actions";
const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-2.5-flash"];
const LEGACY_FALLBACK_MODELS = "gemini-2.5-flash,gemini-2.5-flash-lite";
const FALLBACK_ATTEMPT_MS = 15000;
const MAX_ALT_LENGTH = 2000;
const MAX_REQUEST_LENGTH = 1000000;

// A red circle and a blue rectangle on a light background.
const SAMPLE_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAIAAABqVuVZAAAA5klEQVR4nO3ZwQ3CMAxA0S7BCgzCIMzJA" +
  "myEBEeYoCVO2tjVk/4A9pNvXj7vl1Zapk+QPECAAAEClDhAgAABApQ4QIAAAQKUOEBHAT2vt+nL5AL6iaw3fbdpQJs0A5ku98d+7QLU" +
  "pNNvVAwooNNpVAkorNNjVAaoUydsVANoiE7MCFB9oIE6ASNAgAABAnSgTqtRdiAXBAgQIEC5gcYaNekAOgvQKKNWnUpA/UYBnWJAPUY" +
  "xnXpAMaOwTkmgVqMenapAfzJ10iTJb/4ooLMGCBAgQIASBwgQIECAEgcIECBAgBIHaKMvhEf+oPVsyUYAAAAASUVORK5CYII=";

const DEFAULT_SYSTEM_PROMPT =
  "You write concise, accurate accessibility alt text for Bluesky social media posts. " +
  "Describe what is actually visible in the image clearly and objectively in 1 to 4 sentences " +
  "(strictly under 1,000 characters). " +
  "For screenshots, social media posts, memes, charts, or diagrams, accurately transcribe key " +
  "visible text, labels, numbers, and usernames. " +
  "Output ONLY the alt text itself—no preamble, no labels like 'Alt text:', and no markdown fences.";

const DEFAULT_SETTINGS = {
  enabled: false,
  shareCaption: false,
  portalUrl: "",
  provider: "openai",
  endpointUrl: "",
  apiKey: "",
  model: "",
  maxTokens: "300",
  primaryTimeoutSeconds: "25",
  totalTimeoutSeconds: "50",
  fallbackEnabled: false,
  fallbackEndpointUrl: "",
  fallbackApiKey: "",
  fallbackModels: DEFAULT_GEMINI_MODELS.join(", "),
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};

function parseModelList(raw) {
  const models = String(raw || "").split(/[,\s]+/).filter(Boolean);
  return models.length ? [...new Set(models)] : DEFAULT_GEMINI_MODELS;
}

function boundedInteger(value, defaultValue, min, max) {
  return Math.max(min, Math.min(max, parseInt(value, 10) || defaultValue));
}

class RequestError extends Error {
  constructor(message, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

async function beforeDeadline(deadline, timeoutError, work) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw timeoutError;

  // Impro's fetch bridge only forwards method, headers, and body. The timer
  // limits our wait, and late responses have no path back to the composer.
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError), remaining);
  });
  try {
    return await Promise.race([timeout, work()]);
  } finally {
    clearTimeout(timer);
  }
}

function cleanAltText(raw) {
  if (typeof raw !== "string") throw new RequestError("No alt text returned.");
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (/<\/?think>/i.test(text)) {
    throw new RequestError("The model returned unfinished reasoning.");
  }
  text = text.replace(/^```(?:\w+)?\s*/i, "").replace(/\s*```$/i, "").trim();
  text = text.replace(/^(?:alt\s*text|description)\s*:\s*/i, "").trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  if (!text) throw new RequestError("No alt text returned.");
  if (text.length > MAX_ALT_LENGTH) {
    throw new RequestError("The description exceeds the 2,000-character limit.");
  }
  return text;
}

function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") throw new RequestError("Missing image data.");
  if (dataUrl.length > MAX_REQUEST_LENGTH) {
    throw new RequestError("The image is too large for Impro's plugin connection.");
  }
  const match = /^data:(image\/[\w.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) throw new RequestError("The attachment is missing a supported image.");
  return { mimeType: match[1], data: match[2] };
}

function endpointUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new RequestError("Enter a valid endpoint URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new RequestError("Use an HTTP or HTTPS endpoint URL without embedded credentials or a fragment.");
  }
  return url;
}

function originOf(value) {
  try {
    return endpointUrl(value).origin;
  } catch {
    return null;
  }
}

function geminiEndpoint(base, model, apiKey) {
  const url = endpointUrl(base || GOOGLE_ORIGIN);
  if (url.search) throw new RequestError("Enter a Gemini base URL without query parameters.");
  const modelId = model.replace(/^models\//, "");
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = `${path}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
  return { provider: "gemini", url: url.href, model: modelId, apiKey };
}

function describeRequestError(error) {
  return error instanceof RequestError ? error.message : "The endpoint could not be reached.";
}

class AutoAltTextSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin);
    this.setName("Auto Alt Text");
  }

  async updateEndpoint(urlSetting, keySetting, value, defaultUrl = "") {
    const { settings } = this.plugin;
    const previousOrigin = originOf(settings[urlSetting] || defaultUrl);
    settings[urlSetting] = value.trim();
    const nextOrigin = originOf(settings[urlSetting] || defaultUrl);
    const clearKey = settings[keySetting] && previousOrigin && previousOrigin !== nextOrigin;
    if (clearKey) settings[keySetting] = "";
    await this.plugin.saveSettings();
    if (clearKey) this.refresh();
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    const settings = this.plugin.settings;

    new Setting(containerEl)
      .setName("Auto-generate on image attach")
      .setDesc(
        "Send attached images to the configured endpoint before you post. Generate in the alt-text dialog works with this off.",
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.enabled).onChange(async (value) => {
          settings.enabled = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Include draft caption")
      .setDesc(
        "Send up to 300 characters of your unpublished caption with the image to the primary endpoint and any Gemini fallback.",
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.shareCaption).onChange(async (value) => {
          settings.shareCaption = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Key portal URL (optional)")
      .setDesc(
        "Connect to an Auto Alt Text key portal to configure your endpoint URL, model, and API key automatically.",
      )
      .addText((text) =>
        text
          .setPlaceholder("https://your-key-portal.example")
          .setValue(settings.portalUrl || "")
          .onChange(async (value) => {
            settings.portalUrl = value.trim();
            await this.plugin.saveSettings();
          }),
      )
      .addButton((button) =>
        button
          .setButtonText(
            this.plugin.activePairing ? "Cancel pairing" : "Connect portal",
          )
          .onClick(() =>
            this.plugin.activePairing
              ? this.plugin.cancelPortalPairing(this)
              : this.plugin.startPortalPairing(this),
          ),
      );

    if (this.plugin.activePairing) {
      const approveSetting = new Setting(containerEl)
        .setName("Step 2: Approve in browser")
        .setDesc(
          "Waiting for approval — open the portal, sign in with Bluesky, and click Approve & connect.",
        );
      approveSetting.controlEl.createEl("a", {
        cls: "rounded-button rounded-button-primary",
        attr: { href: this.plugin.activePairing.approveUrl },
        style: { textDecoration: "none" },
        text: "Approve in portal ↗",
      });
    }

    new Setting(containerEl)
      .setName("API provider")
      .setDesc("Choose OpenAI-compatible (llama.cpp, Ollama, OpenRouter, OpenAI) or Google Gemini.")
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({
            openai: "OpenAI-compatible (/v1/chat/completions)",
            gemini: "Google Gemini (generateContent)",
          })
          .setValue(settings.provider)
          .onChange(async (value) => {
            if (settings.provider === value) return;
            settings.provider = value;
            settings.apiKey = "";
            await this.plugin.saveSettings();
            this.refresh();
          }),
      );

    new Setting(containerEl)
      .setName("Endpoint URL")
      .setDesc(
        settings.provider === "gemini"
          ? "Leave blank for https://generativelanguage.googleapis.com, or enter a custom Gemini-compatible base URL."
          : "Full chat-completions URL (e.g. https://your-host/v1/chat/completions).",
      )
      .addText((text) =>
        text
          .setPlaceholder(
            settings.provider === "gemini"
              ? "https://generativelanguage.googleapis.com"
              : "http://localhost:8089/v1/chat/completions",
          )
          .setValue(settings.endpointUrl)
          .onChange((value) => this.updateEndpoint(
            "endpointUrl", "apiKey", value, settings.provider === "gemini" ? GOOGLE_ORIGIN : "",
          )),
      );

    new Setting(containerEl)
      .setName("API key")
      .setDesc(
        "Stored on this device. Enter the endpoint first. Changing the provider or endpoint origin clears this key.",
      )
      .addText((text) => {
        text.el.setAttr("type", "password");
        text.setPlaceholder("Optional for local servers without auth")
          .setValue(settings.apiKey)
          .onChange(async (value) => {
            settings.apiKey = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Model")
      .setDesc(
        settings.provider === "gemini"
          ? `Gemini model ID. Leave blank for ${DEFAULT_GEMINI_MODELS[0]}.`
          : "Model name passed in the request body (optional for single-model llama.cpp servers).",
      )
      .addText((text) =>
        text
          .setPlaceholder(
            settings.provider === "gemini" ? DEFAULT_GEMINI_MODELS[0] : "Qwen3.5-9B",
          )
          .setValue(settings.model)
          .onChange(async (value) => {
            settings.model = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Max tokens")
      .setDesc("Maximum completion tokens for generated alt text.")
      .addText((text) =>
        text
          .setPlaceholder("300")
          .setValue(String(settings.maxTokens))
          .onChange(async (value) => {
            settings.maxTokens = value.trim() || "300";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Primary timeout (seconds)")
      .setDesc(
        "Time allowed for the primary model response (5–120 seconds), within the total time limit.",
      )
      .addText((text) =>
        text
          .setPlaceholder("25")
          .setValue(String(settings.primaryTimeoutSeconds ?? "25"))
          .onChange(async (value) => {
            settings.primaryTimeoutSeconds = value.trim() || "25";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Total timeout (seconds)")
      .setDesc("Time allowed for permissions, generation, and fallback combined (5–180 seconds).")
      .addText((text) =>
        text
          .setPlaceholder("50")
          .setValue(String(settings.totalTimeoutSeconds))
          .onChange(async (value) => {
            settings.totalTimeoutSeconds = value.trim() || "50";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("System prompt")
      .setDesc("Instructions sent to the vision model when generating alt text.")
      .addTextArea((area) =>
        area
          .setPlaceholder(DEFAULT_SYSTEM_PROMPT)
          .setValue(settings.systemPrompt)
          .onChange(async (value) => {
            settings.systemPrompt = value.trim() || DEFAULT_SYSTEM_PROMPT;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Authorize & test endpoint")
      .setDesc(
        "Authorize the primary endpoint and ask its configured model to describe a built-in sample image.",
      )
      .addButton((button) =>
        button
          .setButtonText("Test generation")
          .onClick(() => this.plugin.testEndpoint(false)),
      );

    new Setting(containerEl)
      .setName("Enable Gemini fallback")
      .setDesc(
        "Send the same draft image to Google Gemini or your fallback URL if the primary server times out, is unavailable, or is rate-limited.",
      )
      .addToggle((toggle) =>
        toggle.setValue(Boolean(settings.fallbackEnabled)).onChange(async (value) => {
          settings.fallbackEnabled = value;
          await this.plugin.saveSettings();
          this.refresh();
        }),
      );

    if (settings.fallbackEnabled) {
      new Setting(containerEl)
        .setName("Fallback Gemini API key")
        .setDesc(
          "Stored on this device. Changing the fallback origin clears this key.",
        )
        .addText((text) => {
          text.el.setAttr("type", "password");
          text.setPlaceholder("Gemini API key")
            .setValue(settings.fallbackApiKey || "")
            .onChange(async (value) => {
              settings.fallbackApiKey = value.trim();
              await this.plugin.saveSettings();
            });
        });

      new Setting(containerEl)
        .setName("Fallback Gemini model(s)")
        .setDesc(
          "Comma-separated Gemini model IDs tried in order if one is overloaded or rate-limited.",
        )
        .addText((text) =>
          text
            .setPlaceholder(DEFAULT_SETTINGS.fallbackModels)
            .setValue(settings.fallbackModels)
            .onChange(async (value) => {
              settings.fallbackModels = value.trim();
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName("Fallback Gemini base URL")
        .setDesc(
          "Optional; leave blank for the official Google Gemini API.",
        )
        .addText((text) =>
          text
            .setPlaceholder("https://generativelanguage.googleapis.com")
            .setValue(settings.fallbackEndpointUrl || "")
            .onChange((value) => this.updateEndpoint(
              "fallbackEndpointUrl", "fallbackApiKey", value, GOOGLE_ORIGIN,
            )),
        );

      new Setting(containerEl)
        .setName("Authorize & test fallback")
        .setDesc(
          "Authorize the fallback endpoint and ask its first model to describe the built-in sample image.",
        )
        .addButton((button) =>
          button
            .setButtonText("Test fallback")
            .onClick(() => this.plugin.testEndpoint(true)),
        );
    }
  }
}

class AutoAltTextPlugin extends Plugin {
  async onload() {
    const saved = await this.loadLocalData();
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === "object" ? saved : {}),
    };
    if (
      !this.settings.fallbackEndpointUrl &&
      parseModelList(this.settings.fallbackModels).join(",") === LEGACY_FALLBACK_MODELS
    ) {
      this.settings.fallbackModels = DEFAULT_SETTINGS.fallbackModels;
    }
    this.pendingRequests = new Map();
    this.pendingPermissions = new Map();
    this.activePairing = null;
    this.postingDisabled = false;

    this.addSettingTab(new AutoAltTextSettingTab(this));
    this.app.on("post-composer-open", () => {
      // The host clears its posting flag when the previous composer closes.
      this.pendingRequests.clear();
      this.postingDisabled = false;
    });
    this.app.on("post-composer-image-added", (_image, context) => {
      if (!this.settings.enabled || context.alt?.trim()) return;
      // The event has a 30s limit. Fallback can take longer, so use the
      // revision-checked background writer instead of returning a result.
      void this._handleAltRequest(context.imageId, context);
    });
    this.registerSlot(ALT_ACTIONS, ({ imageId }) => {
      if (!imageId) return null;
      const busy = this.pendingRequests.has(imageId);
      const button = new VirtualEl("button");
      button.addClass("rounded-button rounded-button-secondary");
      button.setAttr("type", "button");
      button.setText(busy ? "Generating…" : "Generate");
      if (busy) button.setAttr("disabled", "");
      else button.onClick(() => { void this._handleAltRequest(imageId); });
      return button;
    });
  }

  onunload() {
    this.pendingRequests.clear();
    this.postingDisabled = false;
    if (this.activePairing) {
      this.activePairing.cancelled = true;
      this.activePairing = null;
    }
  }

  async saveSettings() {
    await this.saveLocalData({ ...this.settings });
  }

  cancelPortalPairing(tab) {
    if (this.activePairing) {
      this.activePairing.cancelled = true;
      this.activePairing = null;
    }
    tab?.refresh?.();
    new Notice("Auto Alt Text: Portal pairing cancelled.", 3000);
  }

  async startPortalPairing(tab, { pollIntervalMs = 2000 } = {}) {
    if (this.activePairing) {
      this.activePairing.cancelled = true;
      this.activePairing = null;
    }
    let parsedPortal;
    try {
      parsedPortal = endpointUrl(this.settings.portalUrl);
      if (parsedPortal.search) {
        throw new RequestError("Enter a portal URL without query parameters.");
      }
    } catch (error) {
      new Notice(`Auto Alt Text: ${describeRequestError(error)}`, 4000);
      return;
    }

    const portalOrigin = parsedPortal.origin;
    const basePath = parsedPortal.pathname.replace(/\/+$/, "");
    const startUrl = `${portalOrigin}${basePath}/v1/pair/start`;
    const deadline = Date.now() + 60 * 1000;

    try {
      await this._authorize({ provider: "openai", url: startUrl }, deadline);
    } catch (error) {
      new Notice(`Auto Alt Text: ${describeRequestError(error)}`, 4000);
      return;
    }

    let started;
    try {
      const res = await fetch(startUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handle: this.app?.currentUser?.handle || "" }),
      });
      if (!res.ok) {
        throw new RequestError(`The portal returned HTTP ${res.status}.`);
      }
      started = await res.json();
    } catch (error) {
      new Notice(`Auto Alt Text: ${describeRequestError(error)}`, 4000);
      return;
    }

    let approveOrigin;
    let pollOrigin;
    try {
      approveOrigin = endpointUrl(started?.approveUrl).origin;
      pollOrigin = endpointUrl(started?.pollUrl).origin;
    } catch {
      approveOrigin = null;
      pollOrigin = null;
    }
    if (
      !started?.pollToken ||
      approveOrigin !== portalOrigin ||
      pollOrigin !== portalOrigin
    ) {
      new Notice("Auto Alt Text: Portal returned an invalid pairing response.", 4000);
      return;
    }

    const pairing = {
      cancelled: false,
      approveUrl: started.approveUrl,
    };
    this.activePairing = pairing;
    tab?.refresh?.();
    new Notice(
      "Auto Alt Text: Open the approval link in Settings to finish connecting.",
      5000,
    );

    const pollDeadline =
      Date.now() + Math.min(300, boundedInteger(started.expiresIn, 300, 30, 300)) * 1000;

    while (!pairing.cancelled && Date.now() < pollDeadline) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      if (pairing.cancelled) return;

      let pollRes;
      try {
        pollRes = await fetch(started.pollUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${started.pollToken}` },
        });
      } catch {
        continue;
      }

      if (pollRes.status === 410) {
        if (this.activePairing === pairing) this.activePairing = null;
        tab?.refresh?.();
        new Notice("Auto Alt Text: Portal pairing expired. Try again.", 4000);
        return;
      }
      if (!pollRes.ok) continue;

      let data;
      try {
        data = await pollRes.json();
      } catch {
        continue;
      }

      if (data?.status === "denied") {
        if (this.activePairing === pairing) this.activePairing = null;
        tab?.refresh?.();
        new Notice("Auto Alt Text: Portal pairing was cancelled.", 4000);
        return;
      }

      if (data?.status === "approved") {
        let endpointOrigin = null;
        try {
          endpointOrigin = endpointUrl(data.endpointUrl).origin;
        } catch {
          endpointOrigin = null;
        }
        if (endpointOrigin !== portalOrigin || typeof data.apiKey !== "string" || !data.apiKey) {
          if (this.activePairing === pairing) this.activePairing = null;
          tab?.refresh?.();
          new Notice("Auto Alt Text: Portal returned an invalid endpoint configuration.", 5000);
          return;
        }
        this.settings.provider = data.provider === "gemini" ? "gemini" : "openai";
        this.settings.endpointUrl = data.endpointUrl;
        if (typeof data.model === "string" && data.model) {
          this.settings.model = data.model;
        }
        this.settings.apiKey = data.apiKey;
        await this.saveSettings();
        if (this.activePairing === pairing) this.activePairing = null;
        tab?.refresh?.();
        new Notice("Auto Alt Text: Connected! Endpoint, model, and API key saved.", 5000);
        return;
      }
    }

    if (!pairing.cancelled) {
      if (this.activePairing === pairing) this.activePairing = null;
      tab?.refresh?.();
      new Notice("Auto Alt Text: Portal pairing expired. Try again.", 4000);
    }
  }

  _primaryEndpoint(settings) {
    if (settings.provider === "gemini") {
      return geminiEndpoint(
        settings.endpointUrl, settings.model || DEFAULT_GEMINI_MODELS[0], settings.apiKey,
      );
    }
    if (!settings.endpointUrl) return null;
    return {
      provider: "openai",
      url: endpointUrl(settings.endpointUrl).href,
      model: settings.model,
      apiKey: settings.apiKey,
    };
  }

  _fallbackEndpoints(settings) {
    const models = parseModelList(settings.fallbackModels);
    return models.map((model) =>
      geminiEndpoint(settings.fallbackEndpointUrl, model, settings.fallbackApiKey),
    );
  }

  async _authorize(endpoint, deadline) {
    if (endpoint.provider === "gemini" && !endpoint.apiKey) {
      throw new RequestError("Enter a Gemini API key in plugin settings.");
    }
    let allowed;
    try {
      allowed = await beforeDeadline(
        deadline,
        new RequestError("Timed out waiting for endpoint permission."),
        () => {
          const origin = new URL(endpoint.url).origin;
          let permission = this.pendingPermissions.get(origin);
          if (!permission) {
            permission = requestFetchPermission(endpoint.url).finally(() => {
              this.pendingPermissions.delete(origin);
            });
            this.pendingPermissions.set(origin, permission);
          }
          return permission;
        },
      );
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError("Could not check endpoint permission in Impro.");
    }
    if (!allowed) throw new RequestError("Network access was declined or unavailable.");
  }

  async testEndpoint(fallback) {
    const settings = { ...this.settings };
    const label = fallback ? "Fallback test" : "Primary test";
    const deadline = Date.now() + boundedInteger(settings.totalTimeoutSeconds, 50, 5, 180) * 1000;
    try {
      const endpoint = fallback ? this._fallbackEndpoints(settings)[0] : this._primaryEndpoint(settings);
      if (!endpoint) throw new RequestError("Configure an endpoint URL in plugin settings.");
      await this._authorize(endpoint, deadline);
      const testSettings = { ...settings, systemPrompt: DEFAULT_SYSTEM_PROMPT, shareCaption: false };
      await this._attempt(
        endpoint, { dataUrl: SAMPLE_IMAGE }, testSettings, deadline,
        fallback ? FALLBACK_ATTEMPT_MS : boundedInteger(settings.primaryTimeoutSeconds, 25, 5, 120) * 1000,
      );
      new Notice(`Auto Alt Text: ${label} generated a description for the sample image.`, 4000);
    } catch (error) {
      new Notice(`Auto Alt Text: ${label} failed. ${describeRequestError(error)}`, 5000);
    }
  }

  _refreshAction(imageId) {
    this.refreshSlot(ALT_ACTIONS, { keys: [{ imageId }] }).catch(() => {
      // The dialog may have closed while generation was running.
    });
  }

  async _handleAltRequest(imageId, attachedImage = null) {
    if (this.pendingRequests.has(imageId)) return;
    const manual = attachedImage === null;
    const settings = { ...this.settings };
    const { composer } = this.app;
    const request = {};
    const isCurrent = () => this.pendingRequests.get(imageId) === request;
    this.pendingRequests.set(imageId, request);
    try {
      // The host flag is per plugin, so only the final request releases it.
      await composer.setPostingDisabled(true);
      this.postingDisabled = true;
      if (!isCurrent()) return;
      this._refreshAction(imageId);
      const context = attachedImage ?? await composer.getImage(imageId);
      if (!isCurrent()) return;
      if (!context || !Number.isInteger(context.revision)) {
        throw new RequestError("Could not read this image. Reopen the alt-text dialog and try again.");
      }
      const text = await this._generate(context, settings, isCurrent, manual);
      if (!text || !isCurrent()) return;
      const options = { revision: context.revision };
      if (manual) {
        // Leave the suggestion unsaved until the user explicitly presses Save.
        await composer.setAltTextInput(imageId, text, options);
      } else {
        await composer.setImageAltText(imageId, text, options);
      }
      // A false result means the image, revision or dialog changed. Never
      // retry without the original revision or switch to the other setter.
    } catch (error) {
      if (isCurrent()) {
        const message = error instanceof RequestError
          ? error.message
          : "Could not access the composer. Check Impro and the composer permission.";
        new Notice(`Auto Alt Text: ${message}`, 5000);
      }
    } finally {
      if (isCurrent()) {
        this.pendingRequests.delete(imageId);
        if (!this.pendingRequests.size && this.postingDisabled) {
          this.postingDisabled = false;
          await composer.setPostingDisabled(false).catch(() => {
            new Notice("Auto Alt Text: Could not re-enable posting. Reopen the composer.", 5000);
          });
        }
        this._refreshAction(imageId);
      }
    }
  }

  async _generate(context, settings, isCurrent, manual) {
    const deadline = Date.now() + boundedInteger(settings.totalTimeoutSeconds, 50, 5, 180) * 1000;
    const primary = this._primaryEndpoint(settings);
    const useFallback = settings.fallbackEnabled && settings.fallbackApiKey;
    if (primary) {
      await this._authorize(primary, deadline);
      if (!isCurrent()) return null;
      try {
        return await this._attempt(
          primary, context, settings, deadline,
          boundedInteger(settings.primaryTimeoutSeconds, 25, 5, 120) * 1000,
        );
      } catch (error) {
        if (!useFallback || !error.retryable) throw error;
      }
    }
    if (!useFallback) {
      if (manual) {
        throw new RequestError("Configure an endpoint URL in plugin settings.");
      }
      return null;
    }

    if (!isCurrent()) return null;
    const fallback = this._fallbackEndpoints(settings);
    await this._authorize(fallback[0], deadline);
    let lastError;
    for (const endpoint of fallback) {
      if (!isCurrent()) return null;
      try {
        return await this._attempt(endpoint, context, settings, deadline, FALLBACK_ATTEMPT_MS);
      } catch (error) {
        if (!error.retryable || Date.now() >= deadline) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async _attempt(endpoint, context, settings, deadline, attemptMs) {
    if (deadline <= Date.now()) throw new RequestError("The total generation time limit expired.");
    const attemptDeadline = Math.min(deadline, Date.now() + attemptMs);
    const message = attemptDeadline === deadline
      ? "The total generation time limit expired."
      : "The model did not respond before its timeout.";
    return beforeDeadline(attemptDeadline, new RequestError(message, true), () =>
      this._requestAltText(endpoint, context, settings),
    );
  }

  async _requestAltText(endpoint, context, settings) {
    const image = parseDataUrl(context.dataUrl);
    const maxTokens = boundedInteger(settings.maxTokens, 300, 64, 2000);
    const systemPrompt = settings.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    let userPrompt = "Write accessibility alt text for this image.";
    if (settings.shareCaption && typeof context.postText === "string" && context.postText.trim()) {
      const caption = Array.from(context.postText).slice(0, 300).join("");
      userPrompt += ` The draft caption is context for the image: ${JSON.stringify(caption)}`;
    }

    const { apiKey, model, provider, url } = endpoint;
    const headers = { "Content-Type": "application/json" };
    const gemini = provider === "gemini";
    const origin = new URL(url).origin;
    let payload;
    if (gemini) {
      headers["x-goog-api-key"] = apiKey;
      const generationConfig = { maxOutputTokens: maxTokens, temperature: 0.3 };
      if (origin === GOOGLE_ORIGIN && model.startsWith("gemini-3.")) {
        generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
      }
      payload = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }, { inlineData: image }] }],
        generationConfig,
      };
    } else {
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      payload = {
        ...(model ? { model } : {}),
        messages: [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: [
              { type: "text", text: userPrompt },
              { type: "image_url", image_url: { url: context.dataUrl } },
            ],
          },
        ],
        ...(origin === "https://api.openai.com"
          ? { max_completion_tokens: maxTokens }
          : { max_tokens: maxTokens, temperature: 0.3 }),
      };
    }

    const body = JSON.stringify(payload);
    if (body.length > MAX_REQUEST_LENGTH) {
      throw new RequestError("The request is too large for Impro's plugin connection.");
    }
    let response;
    try {
      response = await fetch(url, { method: "POST", headers, body });
    } catch (error) {
      // Impro reports host-side errors through a serialized message.
      if (/failed to fetch|network\s?error|load failed|network request failed/i.test(error?.message)) {
        throw new RequestError("The endpoint could not be reached.", true);
      }
      throw new RequestError("Impro could not send the request to the endpoint.");
    }
    if (!response.ok) {
      const status = response.status;
      const retryable = [408, 429, 500, 502, 503, 504, 529].includes(status);
      throw new RequestError(`The endpoint returned HTTP ${status}.`, retryable);
    }
    const data = await response.json().catch(() => {
      throw new RequestError("The endpoint returned invalid JSON.");
    });
    if (gemini) {
      const candidate = data?.candidates?.[0];
      const reason = candidate?.finishReason;
      if (reason === "MAX_TOKENS") {
        throw new RequestError("The model ran out of output tokens. Increase Max tokens and try again.");
      }
      if (data?.promptFeedback?.blockReason || (reason && reason !== "STOP")) {
        throw new RequestError("Gemini did not return a complete description.");
      }
      const parts = candidate?.content?.parts;
      const text = Array.isArray(parts)
        ? parts.filter((part) => !part?.thought && typeof part?.text === "string")
            .map((part) => part.text).join("")
        : "";
      return cleanAltText(text);
    }

    const choice = data?.choices?.[0];
    if (choice?.finish_reason === "length") {
      throw new RequestError("The model ran out of output tokens. Increase Max tokens and try again.");
    }
    if (choice?.message?.refusal || (choice?.finish_reason && choice.finish_reason !== "stop")) {
      throw new RequestError("The model did not return a complete description.");
    }
    return cleanAltText(choice?.message?.content);
  }
}

module.exports = { default: AutoAltTextPlugin };
