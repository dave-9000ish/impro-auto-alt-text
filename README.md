# Auto Alt Text for Impro

Draft image descriptions with **Generate** in Impro’s alt-text dialog, or enable automatic generation when you attach an image. The plugin supports OpenAI-compatible vision endpoints and Google Gemini.

## Requirements

Use an Impro build with the [0.0.28 composer API](https://github.com/improsocial/impro/blob/main/impro-plugin/docs/docs.md#composeractions) or a compatible later version. Impro provides the SDK. You can use the standard host without the custom composer branch.

Approve the **composer** action permission when installing or updating. This lets the plugin read attached images and draft captions, update image descriptions and temporarily disable posting during generation. Endpoint access still requires separate approval.

**Generate** drafts text in the dialog. Press **Save** to keep it. Automatic generation writes directly to images with empty alt text. Both paths respect changes made while the request is running. While an image is being described, its button shows **Generating…** and the Post button stays disabled until all pending descriptions finish.

## Installation and setup

1. Place `main.js` and `manifest.json` in `plugins-local/auto-alt-text/` in the Impro checkout. Start the local app and install **Auto Alt Text** from **Community Plugins**. For published releases, Impro also supports **Settings → Advanced → Install plugin from URL**. [Plugin repository](https://github.com/dave-9000ish/impro-auto-alt-text)
2. In **Settings → Plugins → Auto Alt Text**, either:
   - **Key portal (one-click):** Enter a compatible key portal URL in **Key portal URL**, click **Connect portal**, open the approval link to sign in and approve, and your endpoint URL, model, and API key will populate automatically; or
   - **Manual setup:** Choose a provider and enter the full OpenAI-compatible chat-completions URL or a Gemini base URL. A blank Gemini base URL uses Google’s endpoint, and a blank Gemini model uses `gemini-3.5-flash-lite`.
3. Set the vision model and API key if your server requires them. **Test generation** authorizes the endpoint and sends a built-in sample image to the configured model. Set the endpoint before the key. Changing its origin or switching the primary provider clears the associated key.
4. To use Gemini as a fallback, turn on **Enable Gemini fallback**, set its endpoint and key, and click **Test fallback** to try the first model in the list. The defaults are `gemini-3.5-flash-lite` and `gemini-2.5-flash`.

## Draft data and time limits

- **Generate** sends the selected image to the configured endpoint. **Auto-generate on image attach** sends images as you attach them, before you post. New installations start with automatic generation off.
- **Include draft caption** also sends up to 300 characters of unpublished caption text. This is off by default. If Gemini fallback is enabled, it can receive the same image and any enabled caption context.
- Automatic fallback handles timeouts, rate limits, and transient server or network errors. A denied network permission, an invalid key, or an incomplete or blocked model response ends the request.
- The default wait is up to 25 seconds for the primary response and 50 seconds total, including permissions and fallback. Impro’s current plugin fetch bridge does not support canceling an HTTP request already in progress. Responses that arrive after their deadline are discarded.
- API keys are masked in the settings UI and saved in Impro’s device-local plugin storage.

## License

0BSD
