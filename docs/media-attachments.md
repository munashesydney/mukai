# Audio and video input

Model settings have independent image, audio-input, and video-input switches. Mukai sends supported media as SDK file parts with its verified MIME type; it does not silently replace audio with a transcript or video with sampled screenshots.

## Media tool

The former Image tool is now **Media**, with six actions:

| Action         | Result                                  |
| -------------- | --------------------------------------- |
| `read_image`   | Image metadata only                     |
| `view_image`   | Image pixels for the next model step    |
| `read_audio`   | Audio container type and byte size only |
| `listen_audio` | Original audio for the next model step  |
| `read_video`   | Video container type and byte size only |
| `view_video`   | Original video for the next model step  |

Each action takes exactly one `path`, `attachmentId`, or `artifactId`. Paths target the active local computer or VM; saved IDs are resolved by the host without a copy. Inspection requires that model input capability; metadata reads do not. `copy_attachment` preserves original bytes for images, audio, video and documents in both local and VM modes.

Inspection tool results carry file parts rather than base64 JSON. The transport places audio/video after the complete tool result group as model input. Context and transport limits update `mediaIncluded` and `mediaDelivery`; metadata reads report `metadata_only`. Container checks do not certify a codec or imply model comprehension. The tool does not produce a transcript, sample frames, fetch remote URLs or play media in the UI.

Capability failures, unavailable files, size limits and provider rejections return factual context. Notices contain what happened and whether content is present, with no instructions about what to tell the user. Existing Image assignments migrate to Media, including disabled assignments. Historical Image activity and image previews remain readable.

## Attachment handling

The initial formats are **PCM/float WAV, MP3, MP4, and MOV**, with a **100 MB per-file limit** (100 × 1024 × 1024 bytes) and a **four-attachment limit**. The composer, follow-up editor, upload endpoints, and Media tool use the same file-size cap. Media source files can be local paths, VM paths, saved uploads, or generated artifacts; VM files are transferred in bounded chunks. Image decoding retains its 40-million-pixel and 10 MiB normalized-output limits.

Mukai does not impose an audio/video duration limit. The file picker reflects the selected model. Container/signature checks reject empty, disguised, truncated, and audio-only video containers. Providers perform final codec, duration, request-size, and decoding validation, so a valid container is not a guarantee that a particular model can decode it.

New unsupported attachments are blocked before a chat turn is created, and pending uploads remain available when changing models. Historical unsupported attachments become a text notice identifying the media and its capability mismatch; no bytes or invented transcript are sent. Retrying with a different model uses the same policy. Switching back to a capable model restores the original bytes for history that remains in the model context. Missing media produces an explicit unavailable-content notice. Saved uploads are not changed by these conversions.

Context accounting separates media bytes from text tokens. Compressed file size and base64 length do not determine visual/audio token cost: sampling, resolution, duration, and the model's processor do. Until a provider reports usage, Mukai uses estimated per-part allowances (16,384 video tokens; 8,192 audio tokens) and calibrates conservatively from actual provider input usage during the run. These are estimates, not model limits or a claim about the contents of the media. OpenAI-compatible endpoints are asked for streaming usage; endpoints that explicitly reject that optional field are retried without it and retain estimated accounting.

The Media tool carries audio/video as structured SDK file parts alongside bounded text metadata. Its 100 MiB per-file transport budget is independent of text-result and screenshot-preview budgets. Parallel results still share context capacity, and retained audio/video tool data is bounded to 400 MiB across the context. If media truly cannot fit, `mediaIncluded=false` and a media-specific notice identify the omission; an omitted binary payload is not reported as truncated text. Neither successful file loading nor `inspected=true` alone proves delivery or model comprehension. Mukai never automatically splits or recompresses a video to work around its own checkpoint/text limits.

Checkpoint JSON stores job-scoped, content-addressed references to binary media in `chat_job_media`, including saved tool results and pending approval state. Original encoded bytes are restored into structured SDK file parts when a checkpoint resumes; repeated writes deduplicate bytes within the job. References and immutable binary data are saved atomically, including inside steering transactions. Media is pruned when removed from a checkpoint and cascades away when its job/message is deleted. Older inline checkpoints remain readable. Missing saved bytes produce an explicit unavailable-media notice instead of silently discarding the checkpoint and risking repeated operations. The 32 MiB checkpoint JSON limit now covers text/tool state rather than inline video data, so the pre-compaction safety save can succeed for large media.

Compaction excludes binary audio/video payloads from its text summarization prompt and preserves recorded observations and a media omission note. It does not invent observations from bytes the summary model has not seen. Original uploads stay in chat history and can be reopened through Media. Provider context-overflow errors trigger bounded forced compaction before inference retries. Changing input capabilities invalidates old model checkpoints.

When a provider rejects audio/video input or its request size before producing output or executing a tool in that step, Mukai retries once with the media bytes replaced by context notices. The model can explain the limitation and continue with the user's text. Notices never include raw provider errors or fabricated media descriptions. Completed tool steps and original stored attachments are preserved. Authentication, quota, and network errors are handled separately; an unsuccessful fallback remains a normal provider failure.

## Preset inputs checked October 25, 2026

| Preset models                        | Audio input | Video input | Official source                                                                                                                                                                                                                        |
| ------------------------------------ | ----------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DeepSeek Flash / V4 Pro              | No          | No          | [Model catalog](https://api-docs.deepseek.com/quick_start/pricing/) and [image-only vision API](https://api-docs.deepseek.com/guides/vision/)                                                                                          |
| GLM 5.3                              | No          | No          | [Text-only model](https://docs.z.ai/guides/llm/glm-5.3)                                                                                                                                                                                |
| GLM 5.3 Flash / FlashX               | No          | Yes         | [Input modalities](https://docs.z.ai/guides/vlm/glm-5.3-flash)                                                                                                                                                                         |
| MiMo V2.6 Pro / Flash                | Yes         | Yes         | [Audio input](https://mimo.mi.com/docs/en-US/quick-start/usage-guide/multimodal-understanding/audio-understanding), [video input](https://mimo.mi.com/docs/en-US/quick-start/usage-guide/multimodal-understanding/video-understanding) |
| Qwen 3.8 Max / Flash                 | No          | Yes         | [Max](https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max), [Flash](https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash)                                                                                         |
| Kimi K3, K2.7 Code / Highspeed, K2.6 | No          | Yes         | [Kimi vision input](https://platform.kimi.ai/docs/guide/use-kimi-vision-model)                                                                                                                                                         |

Old preset model records without the new flags inherit these catalog values. Explicit user settings, including `false`, take precedence; unknown custom models default to no audio/video input. Model limits, credentials, and existing image choices remain unchanged.

Google Gemini 2.0/2.5 and 3.x Pro/Flash language-model IDs default to audio/video input, excluding image-generation, TTS, live, and native-audio variants. These inputs use the [Google AI SDK adapter](https://ai-sdk.dev/providers/ai-sdk-providers/google). Other model IDs can be configured manually. OpenAI audio-enabled models use the SDK Chat Completions adapter; the existing Responses adapter remains in use for other OpenAI models. OpenAI video, ChatGPT subscription audio/video, and Anthropic audio/video are unavailable through Mukai's current adapters, so their controls are disabled.

Compatible endpoints receive `input_audio` (WAV/MP3) or `video_url` (inline data URL) parts through the installed SDK. MiMo's documented MIME-prefixed audio data URL is applied only to the recognized MiMo endpoint. No public upload URLs or externally hosted copies are created by Mukai.

Automated tests use a local mock provider to verify actual SDK serialization, persistence, capability changes, and errors; they do not make billable provider calls or certify every codec against live models.

## Transport references

- [AI SDK ModelMessage / FilePart](https://ai-sdk.dev/docs/reference/ai-sdk-core/model-message): files are structured content, accepting binary or base64 data and a MIME type. Base64 is a wire encoding, not text for the language tokenizer.
- [AI SDK OpenAI-compatible provider](https://ai-sdk.dev/providers/openai-compatible-providers): `includeUsage` requests token counts in streaming responses. The installed adapter converts structured video parts to `video_url` data URIs and audio to `input_audio`.
- [Google video input](https://ai.google.dev/gemini-api/docs/video-understanding): native video handling and processor/token budgets differ from compressed file size; provider upload and inline limits remain independent of Mukai's local file cap.
- [oMLX video implementation](https://github.com/jundot/omlx/blob/main/omlx/utils/video.py): one compatible engine decodes video data URIs and applies its model's video processor and frame/token budgets. This confirms the wire format; Mukai's checkpoint and context fixes are provider-independent.

Regression tests cover a 27 MiB video through upload, Media, and a subsequent turn; forced provider-overflow compaction; exact binary restoration after checkpoint restart; approval/steering atomicity; scoped missing references and deletion cleanup; and structured video delivery through compatible and Google adapters.

Run `npm run test:media-ui` after `npm run build:web` for the browser check covering the file picker, blocked pending media, model changes, and media serialization.
