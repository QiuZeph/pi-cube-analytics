import { mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import App from '../App.vue';
// @ts-expect-error The standalone fixture server is plain JavaScript.
import { createMockServer } from '../../mock/mock-server.mjs';

it('keeps one editable session through clarification, drill-downs and unsupported questions', async () => {
  const server: Server = createMockServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected a local TCP listener');
  const location = (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM;
  const original = window.location.href;
  location.setURL('http://127.0.0.1:' + address.port + '/demo/');
  const asks: string[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    if (String(input).endsWith('/ask')) asks.push(String(input));
    return fetch('http://127.0.0.1:' + address.port + input, init);
  };
  const wrapper = mount(App, { props: { fetchImpl }, attachTo: document.body });
  try {
    // happy-dom has no layout engine. Simulate a full viewport per appended result.
    const feed = wrapper.get('#feed-scroll').element as HTMLElement;
    Object.defineProperties(feed, {
      clientHeight: { get: () => 400 },
      scrollHeight: { get: () => 400 + feed.querySelectorAll('.turn-outcome > *').length * 600 },
    });
    feed.scrollTo = ((options: ScrollToOptions) => {
      feed.scrollTop = (options.top ?? 0) - feed.clientHeight;
    }) as typeof feed.scrollTo;
    const input = wrapper.get('#question-input');
    const element = input.element as HTMLTextAreaElement;
    async function ask(question: string, expected: string) {
      if (question === '2') {
        await wrapper.findAll('.option-btn')[1].trigger('click');
      } else {
        await input.setValue(question);
        await wrapper.get('#ask-form').trigger('submit');
      }
      await vi.waitFor(() => {
        expect(element.readOnly).toBe(false);
        expect(wrapper.findAll('.chat-turn').at(-1)?.text()).toContain(expected);
      }, { timeout: 5000 });
      expect(wrapper.get('#question-input').element).toBe(element);
      expect(feed.scrollTop).toBe(feed.scrollHeight - feed.clientHeight);
      expect(element.value).toBe('');
      expect(document.activeElement).toBe(element);
    }

    await ask('查询上月总销售额', '1284560.50');
    await ask('按月查看收入', '请选择收入口径');
    await ask('2', '1120940.80');
    expect(wrapper.findAll('.chat-turn').at(-1)!.get('.followup-chip').text()).toBe('各区域销售额对比');
    await ask('按商品查看上月销售额排行', '前 10 条');
    await ask('找出销售额最高的区域并看其商品排名', '华东区');
    await ask('区域折扣率', '折扣率');
    await ask('各区域销售额对比', '华东区');
    await ask('上月品类销售排行', '数码电子');
    await ask('品牌销售排行', '星澜');
    await ask('上月毛利额', '416720.35');
    await ask('退货率是多少', '尚未定义');
    await ask('你好', '探索电商演示数据');
    const chip = wrapper.findAll('.chat-turn').at(-1)!.get('.followup-chip');
    await chip.trigger('click');
    expect(element.value).toBe(chip.text());
    await ask(element.value, '1284560.50');
    expect(asks).toHaveLength(13);
    expect(new Set(asks).size).toBe(1);
  } finally {
    wrapper.unmount();
    location.setURL(original);
    server.closeAllConnections();
    server.close();
  }
}, 35000);
