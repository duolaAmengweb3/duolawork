import assert from 'node:assert/strict';
import type { Locator } from 'playwright';

export const chatProseSample = [
  '## 分段续写容易漂移',
  '从上一段的末帧继续生成时，**模型只看到末帧**，看不到前面的人物动作和场景变化。',
  '',
  '### 保留场景记录',
  '3. 核对角色和场景。',
  '   - [x] 人物的服装和动作',
  '   - [ ] 家具和道具的位置',
  '4. 更新下一段的镜头。',
  '',
  '| 场景状态与人物服装的完整留存记录 | 当前镜头中所有物体的位置变更与处理情况 |',
  '| --- | --- |',
  '| 已核对 | 待确认 |',
  '',
  '```text',
  'scene-state-with-a-long-identifier-for-verifying-that-code-scrolls-within-its-own-block',
  '```',
].join('\n');

export async function assertChatProse(prose: Locator, fontSize: number, lineHeight: number) {
  await prose.getByRole('heading', { name: '分段续写容易漂移', exact: true }).waitFor();
  const styles = await prose.evaluate(root => {
    const body = getComputedStyle(root.querySelector('p')!);
    const strong = getComputedStyle(root.querySelector('p > strong')!);
    return {
      fontSize: parseFloat(body.fontSize),
      lineHeight: parseFloat(body.lineHeight),
      strongWeight: strong.fontWeight,
      sameColor: strong.color === body.color,
      headingSize: parseFloat(getComputedStyle(root.querySelector('h3')!).fontSize),
      fits: root.scrollWidth <= root.clientWidth + 1,
      overflow: ['.dw-md-table-wrap', '.dw-code-block pre'].map(selector =>
        getComputedStyle(root.querySelector(selector)!).overflowX),
    };
  });
  assert.equal(styles.fontSize, fontSize);
  assert.equal(styles.lineHeight, lineHeight);
  assert.equal(styles.strongWeight, '600');
  assert.equal(styles.sameColor, true);
  assert.ok(styles.headingSize > styles.fontSize);
  assert.equal(styles.fits, true);
  assert.deepEqual(styles.overflow, ['auto', 'auto']);
  const steps = prose.locator(':scope > ol');
  assert.equal(await steps.getAttribute('start'), '3');
  assert.equal(await steps.locator(':scope > li').count(), 2);
  assert.equal(await steps.locator(':scope > li:first-child > ul > li').count(), 2);
  assert.equal(await steps.locator('.dw-md-check-item.is-checked').count(), 1);
}
