/** DuolaBase receipts wrap a provider MCP result; unwrap both without treating errors as empty data. */
export function unwrapConnectorResult(raw: any): any {
  let value = raw;
  for (let depth = 0; depth < 8; depth++) {
    if (!value || typeof value !== 'object') return value;
    const text = Array.isArray(value.content)
      ? value.content.filter((part: any) => part?.type === 'text').map((part: any) => String(part.text || '')).join('\n') : '';
    if (value.isError || value.error || ['failed', 'error'].includes(value.status)) {
      throw new Error(String(value.message || value.error?.message || value.error || text || '连接器读取失败'));
    }
    if (value.invocationId && 'result' in value) { value = value.result; continue; }
    if (value.structuredContent) { value = value.structuredContent; continue; }
    if (text) {
      try { value = JSON.parse(text); continue; } catch { return { text }; }
    }
    return value;
  }
  throw new Error('连接器返回格式暂无法识别，请重试检查');
}
