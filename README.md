# Auto Alt Text for Impro

An [Impro](https://impro.social) plugin that automatically generates accessible alt text when you attach images in the post composer, and adds a **Generate** button in the alt-text dialog.

## Supported Backends

- **OpenAI-compatible vision endpoints** (`/v1/chat/completions`), including `llama.cpp` (`llama-server`), Ollama, LM Studio, OpenRouter, or OpenAI.
- **Google Gemini** (`generativelanguage.googleapis.com`), either as the primary provider or as an **automatic fallback** with a configurable primary timeout and an ordered list of fallback models (e.g. `gemini-2.5-flash, gemini-2.5-flash-lite`).

## Requirements

Requires an Impro build with the `post-composer-image-added` and `post-composer-image-alt-request` plugin events.

## Installation

1. In Impro, open **Settings -> Advanced -> Install plugin from URL** (or your local dev registry).
2. Paste `https://github.com/dave-9000ish/impro-auto-alt-text`.
3. Open **Settings -> Plugins -> Auto Alt Text**, enter your endpoint URL, API key (stored locally on-device via `saveLocalData()`), and model name, then click **Test connection** to authorize the origin.
4. *(Optional)* Enable **Enable Gemini fallback**, paste your Gemini API key, and click **Test fallback** so `generativelanguage.googleapis.com` is pre-authorized whenever your primary server is offline or times out.

## License

`0BSD`
