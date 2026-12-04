import { initialState } from '../reducer.mjs';
import { imagePreviewUrl } from '../user-images.mjs';

/** Only an exact durable request identity replaces its optimistic bubble.
 * Repeating the same text intentionally remains a distinct user message. */
export function pendingInputStates(inputs, eventWindow) {
  if (!Array.isArray(inputs) || !inputs.length) return [];
  const committed = new Set((eventWindow?.entries ?? []).flatMap(entry => {
    const event = entry.event;
    return event?.type === 'user/message' && ['user', 'user-rpc'].includes(event.data?.source?.kind)
      && typeof event.data.source.rpcId === 'string' ? [event.data.source.rpcId] : [];
  }));
  const seen = new Set();
  return inputs.flatMap(item => {
    const local = item?.placement === 'transcript' || item?.placement === 'steering';
    const inbox = item?.source?.kind === 'user' && Array.isArray(item.content);
    if (!local && !inbox) return [];
    const requestId = local ? item.requestId : item.source.rpcId ?? item.id;
    if (typeof requestId !== 'string' || committed.has(requestId) || seen.has(requestId)) return [];
    const text = local ? item.text : item.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (typeof text !== 'string') return [];
    const images = local
      ? (item.attachments ?? []).filter(a => a.type === 'image' && imagePreviewUrl(a.value?.previewUrl))
        .map(a => ({ previewUrl: a.value.previewUrl, name: a.value.name }))
      : item.content.filter(part => part.type === 'image').map(part => part.attachment);
    seen.add(requestId);
    return [{ requestId, state: { ...initialState(), items: [
      { kind: 'text', id: `pending:${requestId}`, role: 'user', text, streaming: false, images: images.slice(0, 32) },
    ] } }];
  });
}
