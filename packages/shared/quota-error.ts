export function isQuotaError(text?: string) {
  return (
    !!text &&
    /^(?:402\s*[:：]?\s*)?["']?(?:TOKEN_QUOTA_EXHAUSTED|(?:对话)?猫粮(?:已)?(?:用完|用尽|不足)(?:，请前往设置购买套餐)?[。！]?)["']?$/.test(
      text.trim(),
    )
  );
}
