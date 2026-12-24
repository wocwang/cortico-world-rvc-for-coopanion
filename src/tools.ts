import type { ToolSpec } from 'cortico/core/types.ts';

/** 工具声明（不含 handler）；`describe.tools` 与 `tools()` 都从这里取。 */
export const RVC_TOOL_DECLS: readonly ToolSpec[] = [{
  name: 'rvc_sing',
  description: 'Play a song from this computer\'s local RVC cover library through the speakers. Use it when the person asks you to sing or play a saved song: "给我唱《起风了》", "来一首", "来首清唱". Pass song when they name a song; omit song to pick a random saved one. kind defaults to the configured singing type (clean vocals unless changed in settings): only pass "cover" when the person explicitly asks for a cover or with backing track, or "clean" when they explicitly ask for vocals only. A new call stops the previous song and any in-progress auto generation first. An exact saved title plays immediately. If the saved title is the same song plus an extra version or performer fragment (anything like "...版", "... cover", "... live", a singer name, or a group name), the tool does NOT play it: it returns the close matches and you must ask the person whether they meant that version. If they say no, call again with the same song and source "bilibili" to look for the original. If the person has turned on library-only pet requests, a missing title is reported instead of being searched online. If no saved title is close, it searches Bilibili and returns a ranked candidate list with BV ids and a plain-language note on title match and warnings. It never starts a video silently. Overlong single videos are never auto-started either: they are listed with a hard blocking warning so you can explain the reason, and the person can then confirm to cover anyway or listen first. A candidate described as a multi-part collection is a collection with N parts: call again with the same bvid and no p to get its part list (number, title, duration, up to 20), then call once more with bvid and p (1-based) or cid to download just that part; a part that is itself overlong is blocked until confirmed. Hard blocking warnings (partial, bad-title such as tutorial / accompaniment / clip / compilation, clickbait, short under a minute, missing-qualifier, overlong) must never be auto-started. When the result you or the person wants has a blocking warning, first tell the person why in plain, friendly everyday words (for example "标题只是包含歌名，可能不是同一首歌" / "标题看着像伴奏、教程或片段" / "标题像标题党" / "视频不到一分钟，像片段" / "这条太长啦" / "少了你要的歌手或版本") and ask whether they still want it. Only after they explicitly confirm they still want it, call rvc_sing again with the same bvid and confirm=true to make the cover — confirm alone is enough, they do NOT need to listen first. Listening is optional: if they want to hear the original first, call again with that bvid and preview=true. Never set confirm=true on your own. weak-match, different-rendition and artist-conflict notes are hints for you to weigh, not hard blocks. Otherwise decide from the person\'s request and the conversation: if one candidate is clearly the song they meant, call again right away with the same song and bvid set to it; if several versions or artists could fit, show a few numbered candidates and ask which one. Either way you may pass title with the song name you want shown and saved (your call how much uploader promo or quality noise to strip; omit it to let the video title be cleaned automatically). That second call downloads the chosen video, starts a one-click cover in the background, saves it to the library and plays it when done; this takes 2-5 minutes, and the tool returns right away with a "generating" message — do not wait, and tell the person playback will start automatically. When there is no song name and the library is empty, it returns an explanation; relay it instead of pretending you sang. Preview mode: when the person is unsure about a song or version and wants to hear it first (for example they ask to audition / 试听 before making a cover), pass preview=true. With preview=true and only song, it searches Bilibili and returns all candidates including ones with blocking warnings (partial, tutorial/accompaniment/clip, under a minute, too long); call again with the same song, preview=true and the chosen bvid (add p or cid for a multi-part collection). It then downloads the original audio and plays it through the speakers right away without separating or converting, saves nothing to the library, never needs the RVC engine, and stops any previous song first. Afterward ask the person whether that is the version they want; if they confirm, call rvc_sing again with the same song and bvid but no preview to make the cover. When the person wants the song sent to QQ as a voice message, pass forQq=true: an exact library result returns QQ voice-message WAV attachment handles, and a generated cover carries them on the later rvc.playback event; pass every handle in order to qq_send\'s voiceFile parameter.',
  tags: ['speak'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      song: {
        type: 'string',
        maxLength: 200,
        description: 'Song name to look up in the saved cover library. Chinese titles with 《》 are fine. Omit to play a random saved song.',
      },
      kind: {
        type: 'string',
        enum: ['clean', 'cover'],
        description: 'clean = vocals only. cover = with backing track. Omit it to use the configured default singing type.',
      },
      source: {
        type: 'string',
        enum: ['library', 'bilibili'],
        description: 'library = use the saved cover library first (default). bilibili = skip close library versions and look for the original on Bilibili; use only after the person rejects a close match returned by the tool.',
      },
      bvid: {
        type: 'string',
        maxLength: 20,
        description: 'A Bilibili BV id from a candidate list returned by this tool. Use it after the person picks one specific video; it downloads that exact video instead of searching again.',
      },
      p: {
        type: 'integer',
        minimum: 1,
        description: 'Part number (1-based) inside a multi-part Bilibili collection. Pass it together with bvid after the tool returns the part list, to download only that part. If bvid points at a multi-part collection and neither p nor cid is given, the tool returns the part list instead of downloading.',
      },
      cid: {
        type: 'integer',
        minimum: 1,
        description: 'Bilibili page cid for one part of a multi-part collection. Same purpose as p; takes priority when both are given.',
      },
      title: {
        type: 'string',
        maxLength: 120,
        description: 'Optional song title to show, save to the library and announce. Use it when you have seen the video title in a candidate list or the person told you how the song should be named; decide yourself which promo, quality tags or uploader chatter to drop, but keep the song name, artist and meaningful version words (live, cover, instrumental). If omitted, the video title is cleaned automatically.',
      },
      forQq: {
        type: 'boolean',
        description: 'Return QQ voice-message WAV attachment handles for this song: on an exact library hit in the tool result, and on the later rvc.playback event after a generated cover. Use when sending the song to QQ as a voice message.',
      },
      preview: {
        type: 'boolean',
        description: 'Preview listen only: download the chosen Bilibili video\'s original audio and play it through the speakers without separating, converting or saving anything; use when the person is unsure and wants to hear it first. Works with any candidate (even those marked partial, tutorial/clip, short or overlong), with bvid, or with just song to search first. Needs no RVC engine.',
      },
      confirm: {
        type: 'boolean',
        description: 'Second-confirmation override for a hard blocking warning. Set true only after you told the person in plain words why this Bilibili result is normally blocked (partial title, tutorial/accompaniment/clip, clickbait, under a minute, missing requested version/artist, or too long) and they explicitly said they still want it covered. It takes effect on its own — the person does not need to preview first. Never set it on your own.',
      },
    },
    required: [],
  },
}, {
  name: 'rvc_find',
  description: 'Search the local RVC cover library by keywords instead of requiring an exact title. Use it when the person asks what songs you can sing, gives a partial or fuzzy title, or asks whether a song is saved. An empty query lists the saved songs (up to limit). Returns exact titles with clean/cover labels; then call rvc_sing with one of those exact titles. If nothing matches, ask the person rather than pretending.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: {
        type: 'string',
        maxLength: 200,
        description: 'Keywords to match against saved titles; empty lists all saved songs.',
      },
      kind: {
        type: 'string',
        enum: ['clean', 'cover'],
        description: 'Only return this kind; omit for both.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: 'Maximum results; default 20.',
      },
    },
    required: [],
  },
}, {
  name: 'rvc_status',
  description: 'Check what the RVC singer is doing right now: playing a song, preparing a cover in the background, idle, or why the last automatic cover failed (the failed step, likely cause and next action). Use it when the person asks whether you are still singing, whether it finished, what is playing, or why nothing is playing.',
  tags: ['read'],
  parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
}, {
  name: 'rvc_stop',
  description: 'Stop the current RVC playback and cancel any cover that is still being prepared in the background. Use it when the person says stop singing, be quiet, or switch away. Returns whether something was playing or being prepared.',
  tags: ['act'],
  parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
}, {
  name: 'rvc_start',
  description: 'Start the local RVC engine and wait until it is ready. Use it when the person asks you to start or open RVC, warm it up, or get ready to sing. A cold start can take tens of seconds; say you are starting it before calling. Starting is idempotent: if the engine is already ready it returns immediately. If it fails, returns the reason so you can relay it instead of pretending.',
  tags: ['act'],
  parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
}, {
  name: 'rvc_convert',
  description: 'Change the voice in one existing recording with the RVC voice. mode "voice" (default) is voice conversion: it keeps what is said and only changes the timbre — use it for speech, lines or short clips. mode "cover" turns a local song file into a full cover through the existing pipeline (separate vocals and backing track → convert the vocal → mix); use it when the person asks you to cover a song file they hand over, for example "你翻唱我桌面上那首歌". For singing or playing saved songs use rvc_sing instead. Pass file as the path to one audio file (wav/flac/mp3/ogg/m4a). If file is a folder, the tool instead lists up to 10 audio files in it, newest modified first, with durations, and you must ask the person which one; it never guesses from vague phrases like "that clip" or "the latest one", so only pass a path or folder the person actually gave. voice defaults to the configured voice; a name that is not installed makes the tool return the available voice names so you can ask again. pitch is semitones from -24 to 24 (default 0); indexRate and protect are 0..1 and default to the last successful settings; format is wav or mp3 (default wav). separator defaults to off in voice mode and uvr5 in cover mode; passing off in cover mode treats the input as already-vocal and skips separation, accompaniment detection and mixing. In cover mode the tool checks after separation whether the input really has a backing track: when the backing track is nearly silent (about 40 dB below the vocal or under -60 dBFS), mixing is skipped and only the converted vocal is saved, and the reply says the input has no backing track. kind applies only to cover mode: "cover" (default) keeps the backing track, "clean" discards it and returns vocals only. Cover mode warns above 15 minutes and refuses above 30 minutes (clean vocals: warns above 30, refuses above 60) because it is much more expensive than voice conversion. Returns the saved path, how long it took and which path was taken, in plain language, so you can tell the person truthfully; technical levels stay in the log. If the engine has to cold-start, the tool waits with a cap; while it is still starting it says so instead of failing. Every successful result also carries one or more QQ voice-message WAV attachment handles (WAV within 16 MiB each; oversized audio is mixed to mono, downsampled or split as needed). When the person asks to send the result to QQ as a voice message, pass every handle in order to qq_send\'s voiceFile parameter; keep it as a voice message rather than text or a file.',
  tags: ['act'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file: {
        type: 'string',
        maxLength: 1024,
        description: 'Path to one audio file (wav/flac/mp3/ogg/m4a), or a folder to list its audio files. Pass exactly what the person gave; do not search for "the latest recording" yourself.',
      },
      mode: {
        type: 'string',
        enum: ['voice', 'cover'],
        description: 'voice = keep what is said and change the timbre (default). cover = full cover of a local song: separate, convert and mix (much slower).',
      },
      kind: {
        type: 'string',
        enum: ['clean', 'cover'],
        description: 'Only used in cover mode. cover = keep the backing track (default); clean = vocals only, discard the backing track.',
      },
      voice: {
        type: 'string',
        maxLength: 64,
        description: 'Voice name (.pth without extension). Omit to use the configured default voice; if the name is not installed the tool returns the available names.',
      },
      pitch: {
        type: 'integer',
        minimum: -24,
        maximum: 24,
        description: 'Pitch shift in semitones, -24..24; default 0 keeps the original key.',
      },
      indexRate: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: 'Index rate 0..1; omit to use the last successful setting. Ignored when the voice has no .index.',
      },
      protect: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: 'Voiceless-consonant protection 0..1; omit to use the last successful setting.',
      },
      format: {
        type: 'string',
        enum: ['wav', 'mp3'],
        description: 'Output format; default wav (lossless), mp3 is smaller.',
      },
      separator: {
        type: 'string',
        enum: ['off', 'uvr5'],
        description: 'voice mode: off = convert the file as is (default), uvr5 = separate vocals first. cover mode: uvr5 = separate first (default); explicit off means the input is already vocals, so no separation, detection or mixing.',
      },
    },
    required: ['file'],
  },
}, {
  name: 'rvc_volume',
  description: 'Set or read the RVC playback volume (0-100). Use it when the person asks to make the song louder or quieter, or gives a volume level. Changes apply to the current song immediately by restarting it at the same position (a brief gap of a few tenths of a second) and to later songs. Pass level for an absolute value, or delta for a relative change; pass neither to read the current volume.',
  tags: ['act'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      level: {
        type: 'integer',
        minimum: 0,
        maximum: 100,
        description: 'Absolute volume 0-100. Takes priority over delta.',
      },
      delta: {
        type: 'integer',
        minimum: -100,
        maximum: 100,
        description: 'Relative change from the current volume, for example -20 for quieter or 15 for louder.',
      },
    },
    required: [],
  },
}];
