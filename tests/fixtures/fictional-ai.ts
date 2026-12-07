// Test-only stand-in for Workers AI in the browser fixtures: fixed, fictional answers by task.
// Nothing here is a real model's output; it only lets the screens show each state.
export const fictionalAi = {
  async run(_model: string, input: { messages: { role: string; content: string }[] }) {
    await new Promise((r) => setTimeout(r, 400));
    const system = input.messages[0].content;
    const usage = { neurons: 20 };
    if (system.includes('タイトル案を 3 つ'))
      return {
        response: {
          titles: [
            'Unity 2D で壁に張り付く問題を PhysicsMaterial2D で直した',
            '摩擦 0 のマテリアルで壁の引っかかりを解消する',
            'velocity をいじる前に見直したい 2D 物理の設定',
          ],
          tags: ['Unity', 'C#', 'ゲーム制作', '物理演算'],
          summary: [
            'Unity の 2D アクションで、プレイヤーが壁に張り付く問題が起きました。',
            'スクリプトで velocity を変える方法では直りませんでした。',
            '摩擦 0 の PhysicsMaterial2D を壁にだけ付けて解決しました。',
          ],
          share:
            'Unity の 2D アクションで、プレイヤーが壁に張り付く問題を直した記録を書きました。摩擦 0 のマテリアルを壁にだけ付けるのがポイントです。',
        },
        usage,
      };
    if (system.includes('質問を 3〜5 個'))
      return {
        response: JSON.stringify({
          questions: [
            '展示したゲームは、どんなジャンルで何人で作りましたか？',
            '制作の途中で、いちばんつまずいたのはどこですか？',
            'そのつまずきを、どうやって乗り越えましたか？',
            '遊んだ人の反応で、印象に残っていることは何ですか？',
          ],
        }),
        usage,
      };
    if (system.includes('語句をやさしく説明'))
      return {
        response:
          'この記事では、壁の Collider に付ける「物理の材質」の設定を指しています。摩擦を 0 にすると、プレイヤーが壁に押し付けられても引っかからずに落ちるようになります。',
        usage,
      };
    return {
      response: [
        '# Unity 2D で壁に張り付く問題を、摩擦 0 のマテリアルで直した',
        '',
        '## 起きたこと',
        'Unity で 2D アクションを作っていたところ、プレイヤーが壁に張り付いて落ちてこなくなりました。',
        '',
        '## 試したこと',
        '最初はスクリプトで `velocity` を書き換えましたが、改善しませんでした。',
        '（AIメモ：ここに書き換えたコードを貼る）',
        '',
        '## 解決したこと',
        '摩擦（Friction）を 0 にした PhysicsMaterial2D を作り、壁の Collider にだけ付けたら直りました。',
        '',
        '## わかったこと',
        '（AIメモ：ここに、次に同じ問題が起きたときに見る点を書く）',
      ].join('\n'),
      usage,
    };
  },
} as unknown as Ai;
