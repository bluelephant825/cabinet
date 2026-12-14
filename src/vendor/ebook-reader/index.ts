export * from "./types";
export {
  EbookReaderView,
  type EbookReaderViewProps,
} from "./components/EbookReaderView";
export {
  LibraryWorkspace,
  type LibraryWorkspaceProps,
  type LibrarySubView,
} from "./components/LibraryWorkspace";
export {
  FoliateReaderController,
  type SelectionEventPayload,
  type FoliateControllerCallbacks,
} from "./foliate/controller";
export {
  HIGHLIGHT_COLORS,
  HIGHLIGHT_COLOR_LIST,
  READER_THEME_PALETTES,
  resolveHighlightAccent,
  resolveHighlightFill,
} from "./foliate/styles";
export {
  cfiContains,
  cfiRangesConnect,
  cfiRangesOverlap,
  findAnnotationForSelection,
  findMergeTargets,
  pickVisibleAnchorRect,
  unionCfis,
} from "./foliate/selection-anchor";
export { computeTextSelectionRects, mergeLineRects } from "./foliate/selection-rects";
export {
  ReaderTtsEngine,
  splitIntoSpeechSentences,
  type TtsStatusSnapshot,
  type TtsVoiceOption,
} from "./foliate/tts";
