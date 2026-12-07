/**
 * How often streamed model output reaches the disk: the main conversation's patch scheduler and a delegation's
 * journal both persist at this pace. A crash loses at most this much of a stream; what the window shows is pushed
 * sooner and separately.
 */
export const STREAM_PERSIST_INTERVAL_MS = 600;
