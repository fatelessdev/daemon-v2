import { KeypressLayer } from '@/contexts/enums';

/** The order the provider offers each key to the layers, first to last. */
export const KEYPRESS_LAYER_ORDER = [
  KeypressLayer.System,
  KeypressLayer.Overlay,
  KeypressLayer.Navigation,
  KeypressLayer.Input,
  KeypressLayer.AgentControl,
  KeypressLayer.Observer,
] as const;
