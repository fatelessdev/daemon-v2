/**
 * Speech-to-text models served by the audio transcription API. Deliberately a
 * separate id space from chat `ModelID`: transcription models have no chat
 * wire format, so chat settings and pickers never offer them. The shared proxy
 * routes still admit and bill them like the other non-chat proxy models.
 */
export enum TranscriptionModelId {
  GptTranscribe = 'gpt-transcribe',
  Gpt4oMiniTranscribe = 'gpt-4o-mini-transcribe',
}

/** Upstream services that serve transcription models. */
export enum TranscriptionModelProvider {
  OpenAI = 'openai',
}
