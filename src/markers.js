/**
 * 从模型回复里提取 [[VOICE: ...]] / [[STICKER: ...]] 标记并从正文移除。
 * 标记本身不会发到 QQ。
 */
export function extractAssetRequests(text) {
  const voice = [];
  const stickers = [];
  const cleaned = String(text ?? '').replace(
    /\[\[(VOICE|STICKER)\s*:\s*([^\]\n]*)\]\]/gi,
    (_all, kind, value) => {
      const tag = String(value ?? '').trim();
      if (tag) (kind.toUpperCase() === 'VOICE' ? voice : stickers).push(tag);
      return '';
    },
  );

  return {
    text: cleaned
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    voice,
    stickers,
  };
}
