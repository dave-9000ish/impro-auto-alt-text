const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  fetch,
  requestFetchPermission,
} = require("@impro.social/impro-plugin");

const DEFAULT_SYSTEM_PROMPT =
  "You write concise, accurate accessibility alt text for Bluesky social media posts. " +
  "Describe what is actually visible in the image clearly and objectively in 1 to 4 sentences " +
  "(strictly under 1,000 characters). " +
  "For screenshots, social media posts, memes, charts, or diagrams, accurately transcribe key " +
  "visible text, labels, numbers, and usernames. " +
  "Output ONLY the alt text itself—no preamble, no labels like 'Alt text:', and no markdown fences.";

const DEFAULT_SETTINGS = {
  enabled: true,
  provider: "openai",
  endpointUrl: "",
  apiKey: "",
  model: "",
  maxTokens: "300",
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};

function cleanAltText(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  text = text.replace(/^```(?:\w+)?\s*/i, "").replace(/\s*```$/i, "").trim();
  text = text.replace(/^(?:alt\s*text|description)\s*:\s*/i, "").trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return text.slice(0, 2000);
}

function parseDataUrl(dataUrl) {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl || "");
  if (!match) return null;
  return { mimeType: match[1], base64: match[2] };
}

class AutoAltTextSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin);
    this.setName("Auto Alt Text");
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    const settings = this.plugin.settings;

    new Setting(containerEl)
      .setName("Auto-generate on image attach")
      .setDesc(
        "Automatically generate alt text when you attach an image in the post composer. You can still use the Generate button in the alt-text dialog when this is off.",
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.enabled).onChange(async (value) => {
          settings.enabled = value;
          await this.plugin.saveSettings();
        }),
      );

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
            settings.provider = value;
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
              : "https://localhost:8089/v1/chat/completions",
          )
          .setValue(settings.endpointUrl)
          .onChange(async (value) => {
            settings.endpointUrl = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("API key")
      .setDesc(
        "Stored only on this device (never synced to your Bluesky account preferences).",
      )
      .addText((text) =>
        text
          .setPlaceholder("Optional for local servers without auth")
          .setValue(settings.apiKey)
          .onChange(async (value) => {
            settings.apiKey = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Model")
      .setDesc(
        settings.provider === "gemini"
          ? "Gemini model ID (e.g. gemini-2.5-flash)."
          : "Model name passed in the request body (optional for single-model llama.cpp servers).",
      )
      .addText((text) =>
        text
          .setPlaceholder(
            settings.provider === "gemini" ? "gemini-2.5-flash" : "Qwen3.5-9B",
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
        "Grants network access to your endpoint origin and verifies connectivity.",
      )
      .addButton((button) =>
        button
          .setButtonText("Test connection")
          .onClick(() => this.plugin.testEndpoint()),
      );
  }
}

class AutoAltTextPlugin extends Plugin {
  async onload() {
    const saved = await this.loadLocalData();
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === "object" ? saved : {}),
    };

    this.addSettingTab(new AutoAltTextSettingTab(this));

    this.app.on("post-composer-image-added", async (image, context) => {
      if (!this.settings.enabled) return;
      if (context.alt && context.alt.trim().length > 0) return;
      await this._handleAltRequest(image, context);
    });

    this.app.on("post-composer-image-alt-request", async (image, context) => {
      await this._handleAltRequest(image, context);
    });
  }

  async saveSettings() {
    await this.saveLocalData(this.settings);
  }

  _resolveTargetUrl() {
    if (this.settings.provider === "gemini") {
      const base = (
        this.settings.endpointUrl || "https://generativelanguage.googleapis.com"
      ).replace(/\/+$/, "");
      const model = this.settings.model || "gemini-2.5-flash";
      return `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    }
    return this.settings.endpointUrl;
  }

  async testEndpoint() {
    const targetUrl = this._resolveTargetUrl();
    if (!targetUrl) {
      new Notice("Auto Alt Text: Set an endpoint URL first.", 4000);
      return;
    }
    const allowed = await requestFetchPermission(targetUrl);
    if (!allowed) {
      new Notice("Auto Alt Text: Network permission was declined.", 4000);
      return;
    }
    try {
      let checkUrl = targetUrl;
      const headers = {};
      if (this.settings.provider === "openai") {
        const parsed = new URL(targetUrl);
        if (parsed.pathname.endsWith("/chat/completions")) {
          parsed.pathname = parsed.pathname.replace(
            /\/chat\/completions$/,
            "/models",
          );
          checkUrl = parsed.toString();
        }
        if (this.settings.apiKey) {
          headers["Authorization"] = `Bearer ${this.settings.apiKey}`;
        }
      } else if (this.settings.apiKey) {
        headers["x-goog-api-key"] = this.settings.apiKey;
      }
      const res = await fetch(checkUrl, { method: "GET", headers });
      if (res.ok || (this.settings.provider === "gemini" && res.status === 405)) {
        new Notice("Auto Alt Text: Endpoint authorized and reachable.", 4000);
      } else {
        new Notice(`Auto Alt Text: Endpoint responded HTTP ${res.status}.`, 4000);
      }
    } catch (error) {
      new Notice(
        `Auto Alt Text: Connection failed (${error?.message || error}).`,
        4000,
      );
    }
  }

  async _handleAltRequest(image, context) {
    const targetUrl = this._resolveTargetUrl();
    if (!targetUrl) {
      if (context.reason === "regenerate") {
        new Notice(
          "Auto Alt Text: Configure an endpoint URL in plugin settings.",
          4000,
        );
      }
      return;
    }

    const allowed = await requestFetchPermission(targetUrl);
    if (!allowed) {
      new Notice("Auto Alt Text: Endpoint permission declined.", 4000);
      return;
    }

    try {
      const altText =
        this.settings.provider === "gemini"
          ? await this._callGemini(targetUrl, context)
          : await this._callOpenAI(targetUrl, context);
      const cleaned = cleanAltText(altText);
      if (cleaned) {
        image.setAltText(cleaned);
      }
    } catch (error) {
      console.error("[auto-alt-text] generation failed:", error);
      new Notice(
        `Auto Alt Text failed: ${error?.message || "request error"}`,
        4000,
      );
    }
  }

  async _callOpenAI(url, context) {
    const headers = { "Content-Type": "application/json" };
    if (this.settings.apiKey) {
      headers["Authorization"] = `Bearer ${this.settings.apiKey}`;
    }
    const maxTokens = Math.max(
      64,
      Math.min(2000, parseInt(this.settings.maxTokens, 10) || 300),
    );
    const userPrompt = context.postText
      ? `Write accessibility alt text for this image. Post caption context: "${context.postText.slice(0, 300)}"`
      : "Write accessibility alt text for this image.";

    const payload = {
      ...(this.settings.model ? { model: this.settings.model } : {}),
      messages: [
        {
          role: "system",
          content: this.settings.systemPrompt || DEFAULT_SYSTEM_PROMPT,
        },
        {
          role: "user",
          content: [
            { type: "text", text: userPrompt },
            { type: "image_url", image_url: { url: context.dataUrl } },
          ],
        },
      ],
      max_tokens: maxTokens,
      temperature: 0.3,
    };

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`);
    }
    const data = await res.json();
    return data?.choices?.[0]?.message?.content || "";
  }

  async _callGemini(url, context) {
    if (!this.settings.apiKey) {
      throw new Error("Gemini API key is required");
    }
    const parsed = parseDataUrl(context.dataUrl);
    if (!parsed) {
      throw new Error("Unsupported image data URL");
    }
    const maxTokens = Math.max(
      64,
      Math.min(2000, parseInt(this.settings.maxTokens, 10) || 300),
    );
    const userPrompt = context.postText
      ? `Write accessibility alt text for this image. Post caption context: "${context.postText.slice(0, 300)}"`
      : "Write accessibility alt text for this image.";

    const payload = {
      systemInstruction: {
        parts: [{ text: this.settings.systemPrompt || DEFAULT_SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: "user",
          parts: [
            { text: userPrompt },
            {
              inlineData: {
                mimeType: parsed.mimeType,
                data: parsed.base64,
              },
            },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: maxTokens,
        temperature: 0.3,
      },
    };

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.settings.apiKey,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`);
    }
    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    return parts.map((p) => p.text || "").join("");
  }
}

module.exports = { default: AutoAltTextPlugin };
