# DECISIONS.md — MyBro 設計判断記録

各判断は「複数案を比較し、長期的に最良と考えたもの」を記録。夜間自律作業中に下した判断を含む。

> 2026-12-16 時点の注意: D1-D13、直後の「夜間作業の状態」、および v0.1 時点の「既知の問題(ISSUES)」は歴史記録である。現在の機能状態・検証方法・制約は `AGENTS.md` と `docs/agent/` 配下の annex を正典とするので、これらの節を未解決問題や現行仕様として扱わない。

## D1. space切替時にwebviewを殺さない方式: 「駐車グループ」方式

**問題**: DockAreaはレイアウトから外れたパネルのコンテンツ(webview)を破棄する。space切替でビューポート構成を入れ替えると、全ページが破壊されてしまう。

**案**:
- (a) 切替時に全タブを破棄し状態保存して復元 — 実装は簡単だが、切替のたびに全ページリロード。フォーム入力・JS状態も消える。却下
- (b) 全spaceのsubtreeを1本のツリーに同居させvisible切替 — ドラッグ操作がsubtreeを跨ぐとcanonicalizeが地獄。却下
- (c) **採用**: 覚醒タブのパネルは常にレイアウト内に居続ける。非カレントspaceのパネルは`visible:false`の「駐車グループ」にまとめる。切替時はレイアウトツリーを「現在spaceのarrangement + 駐車グループ」で**毎回新規生成**する。ツリー手術ではなく生成なので単純かつ決定論的。パネルはレイアウト内に居続けるためwebviewは生存する

**トレードオフ**: arrangementテンプレートは「viewportグループのリスト+各グループのタブ順」に平坦化して保存。入れ子スプリットの軸・サイズはv0.1では失われる(横並び均等分割に再構成される)。視覚的な配置の完全な保存は将来の課題

## D2. お気に入りはspace切替時に「ついてくる」

**問題**: お気に入りは全space共通の同一インスタンスという要件。space Aのビューポートに開いたお気に入りは、space Bに切り替えるとどうあるべきか。

**案**:
- (a) 開いていたspaceに留まる(駐車される) — だが「全space共通」の実感とズレる。別spaceでタイルをクリックした時に「どこかにある」状態になり混乱
- (b) **採用**: 覚醒しているお気に入りは切替時にカレントspaceのarrangementに含めて再配置される=ユーザについてくる。常駐タブという意味論と整合。「どのspaceにいてもお気に入りはそこにある」

## D3. アドレスバーは非制御+editing signal のハイブリッド

NSHのInputは`key`プロパティを持たない(リストはListコンポーネントのkeyExtractorで管理)。URL表示の更新はcontrolledな`value`と`editing`signalで行う: タイプ中はeditingが優先、ナビゲーション完了でeditingをnullにリセットして実URL表示に戻る。タイプ中の再レンダリング上書きを避けるため

## D4. WebViewは常時レンダリング・命令的ナビゲーション

**問題**: url==""の新規タブでWebViewを条件付きレンダリングすると、初回ナビゲーション時にwebviewが存在せずloadも効かない。また`src`をリアクティブにすると「ページ内遷移→entity更新→src変更→リロード」のループ危険がある。

**採用**: WebViewは常時レンダリングし、初期srcはマウント時のurl(なければabout:blank)で固定。以後のナビゲーションは`web.load()`で命令的に行い、`src`は更新しない。ページ内遷移は`onNavigationStateChange`でentityに同期するのみ

## D5. タブの複数選択は明示的な○/●トグルボタン

`onPress`イベントが修飾キー(⌘click)を報告するか未検証。検証コストを避け、各タブ行に選択トグルボタンを置く方式にした。macOS流仪の⌘clickは後日検証して追加する

## D6. ページ内検索は`window.find()`駆動(v0.1)

WKWebViewネイティブの`findInteraction`(macOS 13+)は正規の解だが、nshmのRustクレートで独自NSViewを登録する必要があり工数が大きい。`window.find()`はWebKitがサポートしinjectJavaScriptで駆動できる。v0.1は後者。既知の制限: ハイライトの見た目がブラウザ標準と異なる場合がある、iframe内は検索されない、shadow DOM未対応。将来native crateで置き換える

## D7. スクロール位置は常時レポート方式

sleep直前にJS注入で取得する方式は、injectJavaScriptの戻り値を受け取れない可能性とタイミング競合がある。代わりに`injectedJavaScript`でスクロールリスナー(400ms throttle)を仕掛け、`window.nsh.postMessage`で常時entityに記録する。コストは軽微。復活時はonLoad後に`window.scrollTo`を注入

## D8. 検索エンジンはGoogle直書き(v0.1) — 廃止済み

v0.1 当時は、アドレスバーにURLでない文字列が入力された場合`google.com/search?q=`に流していた。現行実装は `src/searchengine.ts` のプリセット方式であり、この節は歴史記録として残す。

## D9. v0.1から除外/後回しにしたもの(夜間判断)

- **スナップショットサムネイル**: WKWebViewスナップショットAPIはnative crateが必要。sleep表示は💤テキストで代用。native crate着手時に実装
- **ダウンロードの捕捉**: NSH WebViewのダウンロード挙動は未検証。WKWebViewデフォルトではdownload delegateがないとナビゲーション扱いになる可能性。要検証issue化
- **コンテキストメニュー**: WebView上の右クリックをフックするAPIの有無が未確認。要検証issue化
- **自動sleepの音声/カメラ除外**: NSHにメディア状態APIはない。v0.1は「各グループで表示中のタブはsleepしない」「pinned/favoriteは対象外」のみ。音声再生中タブの誤sleepは既知の制限
- **⌘Wでのpinned**: pinnedは閉じられないので⌘Wはsleepにフォールバック

## D10. ドッキング領域の構造的制約は入れない方針に修正

検討時は「ブラウザパネルはcenter限定、ツールはdocks限定」のcanonicalize案があったが、実装して分かった通り駐車グループ方式ではcenter内に駐車グループも同居する。ツールパネルをcenterにドラッグした場合の扱いは**現状未制約**(space切替でcenterが再生成されるとツールパネルがcenterから消える=レイアウトから外れてしまう！)。→ これはバグ級の既知問題。修正方針: space切替のcenter再生成時に、center内のツールパネルを検出して退避し再配置する(ISSUE-001)

## 既知の問題(ISSUES)

- ISSUE-001: ツールパネル(tabs/favorites/extensions)をcenterにドラッグ後にspace切替すると、center再生成でツールパネルがレイアウトから消失する。再生成時にツールパネルを退避・復元する必要あり
- ISSUE-002: ダウンロードの挙動未検証
- ISSUE-003: 右クリックコンテキストメニュー未実装(フックAPIの確認から)
- ISSUE-004: pinned化のUIがない(タブをpin/unpinする操作が現状ない)。データモデルは対応済み
- ISSUE-005: arrangement復元は横並び均等のみ(入れ子split・サイズ非保存)
- ISSUE-006: 音声再生中タブも自動sleepしてしまう
- ISSUE-007: 複数ウィンドウ未対応(v0.3以降の予定通り)
- ISSUE-008: ⌘digitは「フォーカス中グループのn番目」だが、フォーカス追跡が甘い場合別グループに効く可能性

## D11. NSHリアクティビティの重要な動作ルール（検証済み）

- **コンポーネント本体のJS分岐（三項演算子/if）はリアクティブではない**。初回評価のみ。構造の切り替えは必ず`<If when={...}>`を使う
- JSX内の`{expr}`とprops（`layout={layout()}`等）はリアクティブに再評価される
- `<Each of={items} key={...}>`には`key`がある（任意のJSX要素にあるReact式の`key`プロパティではない）。行はkeyで保持され、`key="index"`は位置で保持、関数`(item, index)=>unknown`はその値で保持する。子の`(item, index)`は値ではなくaccessorなので、行の現在値は`item()`/`index()`で読む。2026-12-15にNSH 0.9.0 (24aaed6)の`.nsh/types/nsh/globals.d.ts`とR1の`<Each>`移行・`nsh test --trace`で再検証。旧ルール「keyプロパティは存在しない」は陳腐化していた — 「検証済み」ルールもNSHバージョンと日付を記して再検証する
- signal writeは即座にreadに反映される（batchingで遅延しない）

## D12. DockAreaレイアウトの制約（検証済み）

- **centerのルートは必ず`{type:"split"}`**。tabsグループを直接置くと無効化される
- 空のグループはtidyingで消える → 初期レイアウトは「最初のタブのパネルを含めた状態」で構築するのが正しい手順
- headlessテストのウィンドウは狭く600pt未満 → コンパクト表示になりドックは引き出し化して非表示。ドックの検証は実機GUIかウィンドウサイズ指定が必要
- `onLayoutChange`は初期tidyでは発火しない様子

## D13. 検証方法論: ヘッドレステスト+実機スクリーンショットの二本立て

- `nsh test`のヘッドレスハーネスは高速（3秒/回）でconsole.logが見える。ただしwebviewの実レンダリングとドックは検証できない
- 実機GUIは`screencapture`で検証可能。ホットリロードはmodule-level副作用（bootstrap等）を再実行しないため、大きな変更時は`nsh run`を kill&restart する
- Input要素はaccessibility tree/texts()に現れないが、`type`/`submit`はplaceholderやtestIDでマッチする。**controlled valueが空でない入力はplaceholderでマッチしない**（表示テキスト優先）→ テストでは`testID`を使う
- 常駐している実機`nsh run`には、stepsのJSをstdinへ流す`nsh test --attach=8790`でattachできる。スクリーンショットと`layout()`を実アプリ状態のまま取得でき、ホットリロード後の検証に速い

## 夜間作業の状態（朝のユーザーへ）

**動作確認済み**: アプリ起動 / DockAreaレイアウト描画 / ビューポート毎アドレスバー / URLナビゲーション（example.com実ロード） / ページタイトルの垂直タブへのリアクティブ同期 / お気に入りタイル・spaceスイッチャー・アクション行の描画 / 型チェック・ヘッドレステスト通過

**実装済み・未検証**: タブクリックのfocus-follows-tab / sleep・復活（手動） / 自動sleepタイマー / ⌘T⌘W⌘L⌘F⌘数字 / コピー・ペースト一括 / space切替+駐車グループ / セッション永続化（v4キーで保存中） / ページ内検索バー / スクロール位置保存

**未着手**: pin操作UI / コンテキストメニュー / ダウンロード / nsh packageの.appビルド / 拡張機能置き場の中身 / AIチャット(v0.2)

## 2024-12: vertical-only tabs + custom drag (phase 1+2)

### Browser viewports have no horizontal tab strip
Model decision (user): tabs live ONLY in the vertical list, Arc-style. The strip is collapsed by
returning a zero-size view from `renderTab` for `tab:` panels — the bar sizes purely to content,
so it vanishes. Tool panels keep normal tabs, so their drag rearrangement still works natively.
`tabBarClass` must carry no vertical padding/border, or a line survives on collapsed bars.
Update 2025-12-11: the strip still has no visible tab ui, but browser tabs keep a zero-width
12pt spacer so the bar row survives as the island's top inset; see the focus-ring entry below.

### Node ids must be allocated by the app
DockArea assigns missing node ids internally but NEVER reports them into the controlled layout
the app holds (onLayoutChange does not echo programmatic changes). Every `id` was undefined,
silently breaking group-keyed operations. Fix: `newNodeId()` allocator + `ensureNodeIds` backfill
at bootstrap; every creation site assigns ids.

### Refs: use the callback form
`let x!; ref={x}` does not bind. The working pattern is `ref={(r) => { x = r; ... }}`
(examples/gallery uses it everywhere). Registration side effects belong in the callback.

### measure()/onLayout report NaN width/height (probe technique)
`ref.measure()` returns valid `pagePosition` but `bounds.width/height` are NaN — even on a plain
view, even in onLayout (at least on the headless platform). Workaround: a 1x1 invisible probe view
absolutely pinned at the viewport's bottom-right corner; size = probePos - rootPos.
Positions are consistently valid.

### Custom drag & drop from the vertical list (replaces strip dragging)
- Pan gestures fire on mouse drags: `pan={{x,y}}` + `onPanStart/onPanEnd` (exact origin/translation).
  There is no `onPan` move event — continuous position comes from polling the bound
  AnimatedValues (`getValue()`, ~30fps), which also drive the preview's transform natively.
- Hit-testing copies DockArea's own zones (outer 35% horizontally, then vertically; middle joins).
- Drop applies through layout surgery: `moveTabToGroup` / `moveTabToSplit`.
- The overlay renders ABOVE webviews without issue (verified on device), with
  `pointerEvents: "none"` in style (it is a ViewStyle, not a ViewProp).
- Open watch item: rows capture pans, which may fight vertical scrolling of the tab list.
  If scrolling suffers, constrain with `panActivation`.
- このpolling方式はその後廃止し、scroll viewとのmain-thread negotiationのため
  list container側のresponder + `panActivation` に移行した。現在の整理は末尾の
  tab drag engineの追記を参照。

## 2025-12-10: fallow at strictest settings (dead code gated clean)

- package.json exists now, but only for dev tooling (fallow). MyBro has no runtime
  npm dependencies: NSH is the whole toolchain — bundler, typechecker (TypeScript 7
  native), test runner, module manager (nshm). Do not add runtime deps via npm.
- `.fallowrc.jsonc`: strictest viable config — strict duplication, complexity ceilings
  (cyclomatic 10 / cognitive 8 / unit 40 lines), all dead-code rules at error.
- `App.tsx` is the only runtime `entry`; standalone NSH tests are explicit
  `supportEntry` files because they do not ship in production. New standalone
  test files need an entry there. Anything exported but unused app-internally
  is dead, since no outside consumer exists.
- Health (complexity) findings are baselined in `.fallow-health-baseline.json`
  and duplication in `.fallow-dupes-baseline.json`: `fallow audit` gates only
  NEW problems. Dead code stays at zero, unbaselined.
- measure() `size` does not exist on its result type at all (bounds/pagePosition only,
  sizes NaN): the probe technique is the only way. Confirmed again for the find field.

## 2025-12-11: フォーカスリングは renderToolbar + content overlay

**旧2ピース実装の失敗原因はクリップではなくタブ幅だった。**DockAreaのタブはhorizontal scroll view内でshrink-to-fitされる。`renderTab`が返すviewの`width: "100%"`はグループ幅に解決されず、レイアウト上は実質0幅になる（最小probeでは`width: "100%"`でview自体が`count=0`、固定`width: 200`では描画されることを確認）。高さだけは残るため「見えない12ptバー」は存在していた。`borderTopWidth`自体はmacOS実機で描画される。content overlayやin-flowバーの実験で見えた水平線はisland上端ではなく、その12pt下にあるcontent frameの上端だった。したがって`overflow: hidden`や角丸クリップが上辺だけを消しているわけではない。

**採用方式**: browserタブは横タブUIを出さないまま、先頭タブだけ幅0・高さ12ptのspacerにしてタブバー行を残す。フォーカスリングの上辺と左右の上端はDockAreaの`renderToolbar`で描く。toolbarはtab stripの後ろで`flexGrow(1)`/`flexShrink(0)`を持つbar partなので、幅0のタブが残す全幅をDockArea自身のレイアウトで埋められる。下3辺は従来通りcontent overlayが描く。measure()やレイアウト往復を使わないため、resize時に測定ラグ・座標ズレが起きない。

**検証**: `focus-ring-cap`/`focus-ring-sides`のtestIDを持つheadless regression testが、初期サイズと`setViewport`後で両ピースのx/width一致とcap下端=sides上端を確認する。実機PIL計測では、focus移動後のリングが対象groupだけを囲み、角丸・上下辺・左右縦線が連続することを確認。compact width(<600pt)でも同様に描画される。

**追記: toolbarをbrowser handleにし、角丸半径はislandの外側半径に合わせる。**先頭タブを幅0にしたことで、従来透明タブが兼ねていたDockArea native dragの当たり判定は失われた。ただし固定幅タブで戻すと、scroll strip内の2000pt幅・reveal時の負座標・右端クリップという元の問題が戻る。そこで全幅に伸びるtoolbar自体をbrowser handleにし、statelessなresponder propsから共通のtab drag engineを起動する。通常clickはgroup focus、ドラッグはjoin/split/reorder/favorites dropをvertical listと同じ規則で行う。headlessに加えmacOS実機ターゲットでも、一方のviewport handleから別viewport中央へのドラッグでgroupがjoinすることを確認した。

**tab drag engineの整理**: vertical-list専用だった名前と構造を、`tabDrag` / `startTabDrag` / `updateTabDrag` / `finishTabDrag` の共通engineに改めた。browser handle用の`viewportHandleDragHandlers`とvertical row用の`rowDragHandlers`は入力adapterに過ぎず、drop/reorder/favorites判定は共通engineが担当する。両adapterともPanResponder objectを保持せず、再renderされてもidentityに依存しないstatelessなresponder propsを返す。row側だけは、scroll viewとの negotiationをmain threadで済ませる`panActivation`を維持するためcontainerがresponderを持ち、rowはtouchstartでsource idを報告する。plain touchではtouchend/cancelでsourceを清め、active dragではcontainerのrelease/terminateで清める。drag開始時のmeasurementは並列で行い、generationでinvalidateされなかった場合だけ一括commitする。これにより、速いrelease/terminateや開始の重なりで古いmeasurementが新しいdragを上書きしない。

角丸は`borderRadius: 8`では欠けて見えた。ringはgroupの外縁にflushで、group自体は半径10のrounded clipを持つ。角では半径8の外側弧が半径10のclip円の外側へ出るため、親のclipに削られる。ringのradiusは内側の見え方ではなく外側半径として`ISLAND_RADIUS`(10)に統一する。上下ピースで同じ定数を使い、groupStyleの`borderRadius`ともずれないようにした。

## 2026-12-15: R6 pan-value overlay probe — no migration (NSH 0.9.0 (24aaed6))

Throwaway real-macOS probe (`pan-probe.tsx` / `pan-probe.test.tsx`, removed after the run) compared a responder-only control with a `pan={{x,y}}` target under the same `panActivation` active offsets. Evidence:

- With MyBro's current responder shape (`onResponderGrant` returns true), pan values and responder events did **not** coexist: the multi-move 80pt drag delivered the expected grant and every move, but zero `panStart`/`panEnd`. The native side queues `SetJsResponder { block: true }` for that grant shape, which prevents or ends the native pan.
- With only that blocking return removed in the probe, coexistence did work. The 80pt drag's responder stream was identical to the control: 8 moves at dx 10,20,…,80; dy all 0; coalesced counts all 0; one grant and one release. The same run produced one `panStart` after the first move and one `panEnd` with translation `(80,0)` and bound value `(80,0)`.
- Activation/slop boundaries are not identical to a pure overlay binding: a 3pt drag activated nothing; a 5pt drag produced responder grant/move but no native pan; an 8pt one-move drag still produced no native pan because the platform deliberately reserves the first move for the JS responder veto (`js_pending`), so a pan can start only from a later move.
- Pixel evidence from the nonblocking probe: the magenta chip center was `(440,80)` initially and after the one-move 8pt drag, then `(520,80)` after the 80pt drag (2× screenshot pixels converted back to points), exactly the pointer displacement. Thus animated-value transform binding can follow correctly once the pan is running.

**Verdict: do not migrate the drag overlay.** In MyBro this is not an overlay-only change: making the pan run requires removing the responder's native-scroll blocking return, whose scroll-negotiation equivalence was not proven inside the probe timebox, and exact visual fidelity would still need a hybrid fallback for the first-move/pre-measurement interval. Both are input/interaction semantics changes outside the permitted overlay-follow layer. Hit-testing and overlay positioning therefore remain responder-driven. Revisit only if NSH provides an own-pan exception compatible with blocking responders, or another way to bind the overlay natively without changing responder negotiation or losing first-move fidelity.

## 2026-12-15: R8 security-adjacent non-actions

**Speculative beforeunload delegate: documented non-action.** The V3 delegate/enum code is already absent: `git log -S` shows it added in `d4352a9` and removed in `d344c28`, and the current `ext/mybro-native/src` tree has no `runBeforeUnloadConfirmPanelWithMessage` or `WKBeforeUnloadConfirmResult` remnants. Xcode 27.2's shipping `WKUIDelegate.h` still does not expose the API; the only local SDK header match is the different synchronous legacy WebKit1 `WebUIDelegate` selector. WebKit PR #84568 has since merged into upstream `main` with availability still marked TBA, but upstream merge is not a shipping Apple SDK. Do not re-add anything unless a shipping SDK header exposes the exact API; any such re-examination must also redesign the close path, because the old delegate alone never covered MyBro's unmount-based tab close. The existing synthetic close probe remains unchanged.

**Shim boilerplate sharing: skipped deliberately.** The repeated bridge `post` helper and bridge-ready boot loop live inside installer functions that are serialized with `.toString()` and injected into pages. The unmodified tests require each serialized installer to have no obvious free identifiers, so these bodies cannot reference module-scope shared helpers. The alternatives — parameter-passed helpers whose test and production paths diverge, generated/`eval`ed installer source, or weaker self-containment — cost more security-reviewability than the small duplication is worth. `vaultcapture.ts` remains untouched by design.

## 2026-12-16: tool/browser panelのvisible grip

**tool panelのnative tab幅は固定60ptにする。**`renderTab`の transparent grab stripを`width: "100%"`にすると、DockAreaのhorizontal scroll strip内では幅が循環解決できず0幅になり、見えないだけでなくdrag自体を開始できなかった。かといって2000pt級の広幅固定に戻すと、bottom dockの`history`/`downloads`/`extensions`のようなmulti-panel groupでは後続tabが遠くへ押し出され、insertion slot判定とselected tab revealを壊す。測定でpanel幅へ合わせる方式も、測定ラグ・multiwindow・group移動を伴うため採らない。そこでhit targetはnative tabのまま60x12ptに固定し、中央に28x3pt・`bg-muted-foreground/45`のpillを置く。pill自体は`pointerEvents: "none"`で、hit targetは常に60ptのstrip全体。stripにはpanel名のaccessibility labelと`cursor: "grab"`を持たせる。

**browser panel側はtoolbar中央に同じpillを出す。**browser tabは引き続き幅0のspacerだけにしてhorizontal tab UIを出さず、full-widthの`renderToolbar`をbrowser handleにする設計は変えない。toolbarはscroll strip内のtabと違ってDockArea layout上の残り幅へ実際に伸びるため、ここではmeasurementなしでpillを水平中央に置ける。drag engineやdrop規則は従来通り`viewportHandleDragHandlers`に任せ、gripはvisual affordanceとtest hookだけを追加する。

**regression test**: `dock-grips.test.tsx`が、tool strip/gripの寸法と色、bottom dockの複数strip共存、downloads stripのnative dragによるcenter移動、browser gripの水平中央配置、split後の2個表示、grip自体からのviewport dragを確認する。実機macOS screenshotでも表示を確認した。

## 2026-12-19: リンクコピーのトラッカー除去は明示メニュー方式(melon適応・帰属あり)

melon(Apache-2.0)の`LinkCleaner.swift`に触発されたクリーンリンクコピーを採用した。トラッカーパラメータのリストとホストスコープ照合の設計を`src/linkclean.ts`に適応し、帰属は`NOTICE`+`licenses/Apache-2.0.txt`で行う(実装はSwiftの翻訳ではなく独自TypeScript)。

**melonとの意図的な差異**: melonはペーストボードへのコピー全域(単一・複数・markdown)を無条件でクリーン化する。MyBroはexactコピーを第一級の要件として残す。「Copy Link」や複数選択のプレーンURLコピーは、ペースト展開によるタブ転送ワークフローの入力でありbyte-exactであることに意味があるため、トラッカー除去はしない。クリーン化は「Copy Link Without Tracking」という明示的なメニュー項目でのみ行い、ユーザーが除去を選んだことが分かる形にする。markdown行は共有用コピー(他者に読ませるためのテキスト)なのでクリーン済みURLを使うが、exactは常に同じメニュー内に残る。

実装上のmelonとの差: グローバル名は完全にcase-insensitive(melonの`trkCampaign`扱いの上位集合)、クエリはテキスト再構築で残すパラメータのエンコーディングをbyte-exactに保存、非web URLやno-op入力はそのまま返す全関数で例外を投げない。

## 2026-12-19: camera/mic capture中のtabはauto-sleepしない(melon発想・独自実装)

melon発想のB1を、MyBroでは公開WebKit APIだけで実装した。`WKWebView.cameraCaptureState`/`microphoneCaptureState`はpinned `objc2-web-kit 0.3.2`でもKVO-compliantと明記されているため、既存old-style KVO observerへ2 keyを追加する。unknown key登録はObjective-C例外になり得るのでkeyごとに`respondsToSelector:`で availability を確認し、無い環境ではsilent/inertにする。`None`=0だけを非使用とし、`Active`/`Muted`/未知の非零は使用扱いで、nativeは結合済み`mediaCapture { camera, microphone }`だけをdedupeしてemitする。TypeScript側はboolean 2項目を防御的に検査し、session-onlyのper-tab capture setへ反映する。close/sleep/window teardownでは`clearTabMedia`で除去し、loadStart/navigationでは勝手に消さない(KVO streamを権威にする)。auto-sleepにはこのsetだけを追加し、UI indicatorや権限UIの変更は行わない。

**証拠境界**: Rust/headless testsはconversion・dedupe・payload検証・cleanup・auto-sleep選択を確認したが、実機`getUserMedia`とhardware captureのKVO遷移は未観測である。調査ではNSH macOS dev hostにcamera/microphone usage descriptionが埋め込まれていることを確認した一方、同hostはad-hoc/linker-signedでdesignated requirementがcdhashだった。Apple TN3127もmicrophone authorizationがDRに対して検査され、ad-hoc署名のDRはそのcode versionに紐付くと明記する。さらにnsh 0.10.1のreal test hostはplain child processとしてspawnされ、TCC responsibilityをdisclaimしないため、承認対象はbuild-hashのhost自身か起動側terminal/agentかのどちらでも安定しない。今回のDevin配下のcontextにはusage stringsとdevice entitlementsがあったが、非interactiveな`AVCaptureDevice.authorizationStatus` preflightはvideo/audioとも0(`NotDetermined`)だった。site permissionの事前登録はMyBro自身のsheetを bypass するだけでsystem TCCは bypass できず、ここで`getUserMedia`を強行すればinteractive approvalが必要になる。conditional preflightはskipするだけで実証を生まないため、real capture probeは追加・実行しなかった。

## 2026-12-19: sleepスナップショットサムネイル(C2)

SPECのsleep仕様が当初から謳う「スナップショットサムネイル(WKWebView snapshot APIで撮影、リロード中のプレースホルダに使用 — Edgeにすらない機能)」を実装した。D9で「native crate着手時に実装」と延期されていた項目の完成。

**採用設計**:

- captureはdocumented `takeSnapshotWithConfiguration:completionHandler:` (macOS 10.15+)のみ。rectはdocumented default(view bounds)のまま、`snapshotWidth`だけをview幅(上限480pt)に設定する。private API不使用。
- **fire-and-forget原則**: sleep/favorite変換/closeはasync snapshotを一切待たない。captureはload完了後(650ms debounce)とactivation edgeにスケジュールし、**fire時点のnav stateがsettled real page(loading中でもabout:でもない)のときだけ実行する** — debounce window内にnavigationが再開した場合やabout: pageのfinishでは、transitional/blank内容で最後のgenuine captureを上書きしない。抑制はcaptureを失わない: interrupting navigationのfinishが改めてscheduleする。sleep/favorite変換では直前refreshを試みるだけ。immediate wakeでは1つ前のcaptureが見えることがある — teardownをblockしないことの明記されたトレードオフ。
- **error pageはcaptureしない**: 生成error pageはbrowser UIであってpage contentではなく、最後の genuine captureを上書きしてはいけない。
- **generation registry**: per-tab単調generationをnative process内で管理し、stale completion(newer capture開始後またはremove後に到着したもの)はwriteしない。closeのremoveはinvalidationを兼ねる。
- **file APIはnative moduleに限定**(read/remove/cleanupのみ、writeメソッドは意図的に存在しない): rendererはfilesystem grantを一切必要としない。tab idはASCII alphanumeric+dash(64字以内)のみに検証されtraversal/separatorは入れない。writeはunique temp file + renameのatomic pair、readはJPEG magic + 256KB上限を検証したものだけをdata URLで返し、corrupt/oversized/absentはすべてnull(=「placeholderなし」の製品意味)。
- **incognito二重防御**: TypeScript側はentity privacy bitでcapture要求自体を出さず、native command layerもincognito componentのcaptureThumbnailを拒否する。incognitoのthumbnailは一切captureもpersistもしない。
- **wake overlayはsession-only**: sleeping→awakeのexact transitionでのみmarkerが立ち、remountされたwebviewのfirst load completionまたはload errorで退場。z-indexではなく通常のsibling paint order(webviewの後に描画)、pointer-events完全無効、inset-0 cover+top。遅延resolveしたreadがoverlayを復活させないようgeneration counter + unmount flagで race guard。
- **startup orphan sweep**: 起動時にliveでないtab idのfileとinterrupted temp fileを削除(foreign file/directory/symlinkは触らない)。
- `.fallowrc.jsonc`に`ignoreDependencies: ["mybro-native"]`: native crateはnsh.jsonのpath dependencyとしてhost binaryにリンクされる runtime-provided packageであり、package.jsonに宣言できない。新規importerごとに同じ構造的false positiveがfatal errorとして再発するため、fallowのdocumentedなignoreDependenciesの使用例そのものとして設定した(code中のsuppression markerではない)。

**証拠境界(2026-12-19、macOS 27.2.1 Build 26B131 arm64 Liquid Retina backing scale 2の単一実機)**:

- 実機harness(PHASE2 PASS)が証明したもの: 実loopback pageのcaptureが`960x638px`のvalid JPEG(上限480pt×backing scale 2.0 = pixel幅960 — `snapshotWidth`がpointsでsnapshotがbacking scaleでrasterizeされることの実測)として書き出されること、fixtureの平坦色fixtureで11607 bytes(256KB上限を大きく下回る)、magic/byte bound/構造parse一致、page自身のdecoder(canvas)でtop rgb(224,49,48)/bottom rgb(33,64,216) — fixture色#e03030/#2040d8とほぼ一致(JPEG quality 0.6の平坦色はほぼ無損失)、**NSHの`Image`がdata:image/jpeg;base64 URLをdecodeしonLoadのpixel sizeがJPEG構造parseと一致する**(overlayの中核的実現可能性)、incognito componentのcaptureがnative refusalでfileを生まない(logにも`ignored captureThumbnail of an incognito webview`)、degenerate幅(1x1)がfileを生まない、path-like idがread/removeでreject、absentがnull、remove後readがnull、close順序のraceでfileが残らない、cleanupがorphanを sweep しkeepを残しempty keepで全削除すること。
- Rust unit testが証明するもの: generation invalidation logic、tab id/data dir validation、cleanupのforeign/symlink保護、corrupt/oversized fileがabsent扱い、atomic writeのround trip。
- headless test(28件)が証明するもの: wake markerがsleeping→awakeのexact transitionに限ること、incognito不mark、capture gating、debounce coalescing、debounce window内でnavigationが再開した場合のstale capture抑制とinterrupting navigation finishによる再schedule、about: page finishの不capture、activation edge、error page skip、overlayの表示/退場/遅延read race、entity deathでのfile削除、orphan sweepのkeep set。
- **証明されていないもの/残る境界**: (1) captureの完了とcloseのremoveが同一JS turn内で2つのnative channelを逆順で横断する病理的interleavingでは、writeがremoveより後に着いてorphan fileが1つ残りうる — 実際のclose経路(captureは常にcloseよりreal timeで先行する)では起こらず、残っても起動時のorphan sweepが回収する。generation機構は「capture開始がinvalidationに先行する」通常raceのみを防ぐのであって、channel inversionを防ぐものではない。(2) completionのthreadingは未測定 — main/non-mainどちらでも正しい実装だが、どちらで来たかは観測していない。(3) hidden/occludedだがliveなwebviewのsnapshot内容、4K外部display等 backing scale 2以外での挙動は未測定。(4) wake overlayの実際のvisual表示(実ブラウザapp内でのsleep→wake)は実機目視していない — overlayのrender logicとdata URL decodeは証明したが、production browser windowでのend-to-endのvisual確認は残る。(5) 大きなpage(写真の多いpage等)のcapture byte size分布は未測定 — 平坦色fixtureの11607Bは下限に近い値。

## 2026-12-19: private tabがあるときのquit警告(C7・melon発想だが意図的に別物)

melonの`QuitConfirm.swift`はChrome式の「Hold ⌘Q to Quit」HUDで、保護対象は**誤打鍵**(⌘W/⌘Tabとの打ち間違い)であり、menu/Dockからのquitやlogoutは素通りし、opt-out設定も持つ。MyBroのC7はこれとは発想レベルで別のものとして設計した: 保護対象は誤打鍵ではなく**回復不能なprivate state**である。session persistenceはincognito tabをあらゆる表現(entity map/owner map/dock panels/arrangement)からscrubするため、liveなincognito tab entityはquitした瞬間に一切の復元手段なく消える。だから警告はkeyboard/menu/Dockを問わず**すべてのintercepted quit request**に適用し、このsliceではopt-outを持たない。ただし対象はNSHが`quitRequest`にrouteするrequest(Quit item/platform shortcut/Dockのquit)に限られ、system logout/restart/shutdownはMyBroが`Application.setQuitRequestOptions({ system: true })`をopt-inしていないためintercept自体されず警告は発動しない — このsliceでは意図的にそのoptionを有効化しない。実装の翻訳・コピーは一切行っていない(melonはinspirationのみ)ため、新たな帰属は不要。

**採用設計**:

- closeflowのquit state machineに統合し、App.tsx側のwrapperにはしない。quit試行は「private警告 → 既存のbeforeunload batch probe」の2段構成になり、警告は**probeより先**に来る。cancelならprobeは一度も走らず、quit requestはちょうど1回だけcancelされる。approveなら既存batchが不変のまま進み、protected pageがあればgeneric Stay/Leaveが続く — この複合ケースで2つのpromptが連続するのは意図的。
- count/copyのtruthは純粋helper `src/privatequit.ts` に隔離: 入力は`tabs()`だけ、copyへの補間はcountのみ。title・url・host・favicon等のpage dataは絶対にdialogに入れない。数える対象はincognito bitを持つ全live tab entityで、sleeping/unmountedも含む(app生存中はrestorableだがquitで全滅するため)。closed tabは数えない(incognito closeはclosed stackに入らない設計)。popup windowはtab entityではなくcount外。
- **fail closed**: dialog error/rejection/approvalなしのcloseはすべてquit cancel扱い(escapeだけを有効なdismissalとし、backdrop dismissalは有効化していない)。beforeunload probeのfail-openとは意図的に逆で、失うものが回復不能なprivate stateだからである。
- 繰り返しのquit requestは警告表示中はcoalesce(platformは1つのpending confirmationを共有し、生き残ったrequestが1回だけ応答する)。window close active中のquitは従来通りdeferされ、警告はdeferred quitが実際に始まる時に出る。警告表示中にwindow closeがactiveになった場合、approvalは状態を再検査してdeferする — requestを失わず、window closeをbypassもしない。defer解消時はfresh attemptとしてcountを再導出し、private tabが残っていれば警告を再表示する(window closeがresident incognitoを破壊するため集合は変わりうる)。test resetにはgeneration counterでstale resolutionを退役させる。
- 非主張: countはquit attempt開始時点のpoint-in-time truthであり、dialog/probe未解決の間に新規作成されたincognito tabはそのattemptの警告対象外。永続化もpage到達surfaceもなし。quit時のprivate tab teardownは従来通りunmount-basedでreal unload pipelineはない。

**証拠**: closeflow unit test 13件追加(no-incognito不変/cancelでprobe不実行・cancel恰好1回/approve後にprobe・quit/approve後のbeforeunload保護と2連promptの順序/繰り返しcoalesce/window close deferral両方向とcount再導出/dialog error・rejectionでfail closed/sleeping・unmountedもcount/resetでstale退役/copy truth)、window-lifecycle opened-app test 2件(real App quitRequest経路+real AlertDialog wiringでcancel後app生存・2回目も再警告、approveで実際にquitしsessionにincognito traceなし — copyのexact match assertionがno-page-data証明を兼ねる)。実機harnessはnative非変更のpure shell sliceのため未実施。

## 2026-12-19: バックグラウンドロード白紙化(melon-9e0cdc6類)は測定先行 — ワークアラウンド不採用(A2)

melonのbug class「hidden/zero-frameのままloadが完了したwebviewが、foreground復帰後もrelayoutまで白紙に見える」について、MyBroで予防的ワークアラウンド(foreground時の強制reloadやlayout perturbation)を入れるかは**実測で決める**方針を取った。症状ベースの類似だけで対症療法を移植すると、不要なreloadは状態喪失リスクと電力コストを伴う。

**測定**: 実機webview harnessにcompositor-truthプローブを追加した。productionと同一の機構(NSH DockArea `panel_slot`の`.hidden()` = `taffy::Display::None`と同じtailwind `hidden` class)でwebviewを隠し、dribbleする緑fixtureを(1)ナビゲーション前からhidden、(2)load途中でhidden(報告形状そのもの)、の各形状でロード完了させ、window server compositeスクリーンショット(takeSnapshotではない)で再表示後の描画を計測した。hidden中のページ内状態は報告の前提条件を正確に再現していた(visibilityState hidden、innerWidth/Heightとも0、rAF停止、それでもloadは完了)。結果: 全サイクルで再表示後にfixtureの緑が全面にcompositeされた — **白紙化は再現しなかった**(3回の独立した計測runで同一のblank-probe結果 — うち2回はfull green lane、初回のlaneは修正済みanalyzer色分類false alarmというインフラ起因でのみ赤かったがスクリーンショットは有効で修正済み分類器で再解析済み、macOS 27.2.1単一マシン)。正確な主張は「show後の最初のrelayoutで描画が正しく回復し、持続的なblank compositor状態は存在しなかった」であり、bug classの不在の証明ではない。範囲と caveatは`docs/agent/nsh-webkit-platform.md`のA2セクションが正典。

**採用**: ワークアラウンドは入れない。プローブはreal-webview laneの常設計測として残し、再現が検出されても laneは赤くしない(測定証拠として出力される) — ただしプローブ自身の破損(screenshot欠損・marker不在・hidden中の不可視性が証明できない等)はinfrastructure failureとしてlaneを赤くする。将来WebKit更新やsleeping tab経路で症状が出た場合は、このプローブの証拠を起点に再検討する。

## 2026-12-19: melon候補群の延期・測定先行判断とA3プラットフォーム制約(C4/C3/C5/C6/C8/A4/A5/A3)

melon調査で挙がったうち、採用しなかったが否定もしない候補群の記録。いずれも現時点のorchestration判断であり、ユーザーレビューに委ねる。

- **C4 MRUスイッチャー(延期・実機プローブが前提)**: melonはCtrl+TabのフローティングMRUパネル(サムネイル付き、hold-step/release-commit、cross-space挙動)を持つ。MyBroはclose-focus用のMRUデータを既に持ち、C2サムネイルで視覚版の魅力は上がったが、現行Ctrl+Tabはパネル順を巡回するだけ。実装は延期する: 前提として「WKWebViewがfocusを持つとき、rawなControl keyup/holdイベントがbrowser chromeに届くか」の実機プローブが必要。親偵察ではNSH v0.10.1が公開`onKeyDown`/`onKeyUp`・modifier遷移・keymap `repeat`をdocument/implementしていると分かっているが、それはMyBroでの製品証拠ではない。keyupが不可靠ならtimeout-commit fallbackを評価する — hold/releaseが存在するかのようなUIを作らない。再検討トリガ: 当該実機プローブの結果。
- **C3 memory-pressure sleep(測定先行)**: melonはmemory pressureでhiddenページをunloadする。MyBroは時間ベースのauto-sleepのみ。WKWebViewのprocess pool共有で効果が不確かなので、実装に入る前に「MyBroのsleepが実際にメモリを解放するか」の計測をゲートとする。再検討トリガ: その計測で有意な解放が示された場合。
- **C5 悪性ホストナビゲーションブロッキング(最大作業量・延期)**: license gateは明示のままとする。親調査の事実記録(法的結論ではない): urlhaus-filter READMEはproject/filter側をCC0+MIT、URLhaus自体をCC0と宣言; phishing-filterはsourceをCC0+MITとする一方generated filtersはCC BY-SA 4.0で、upstreamはOpenPhish free-of-charge、IPThreat CC BY-SA 4.0、PhishTank free-of-charge。採用には意図的なlicense/termsレビューと帰属・share-alike評価が必要であり、ここでは法的結論を述べない。melonのprivacy shapeも記録: ホストリストはローカルにダウンロードしURL毎のクエリは決してしない、NEVER_BLOCKの共有プラットフォームでプラットフォーム全体の誤検知を避ける。再検討トリガ: 当該ライセンスレビューの実施とユーザー判断。
- **C6 DevTools(優先度低・限定)**: 公開`WKWebView.isInspectable`(macOS 13.3+)は外部Web Inspectorからinspect可能にするだけで、in-app inspectorをプログラム的に開くものではない。melonの`developerExtrasEnabled`はprivate keyでありコピーしない。将来のMyBro sliceはせいぜい外部Inspector attach/enablementの限定判断であり、Chrome的なDevToolsではない。
- **C8 media-session表示**: 任意の磨きとして残るのみ。
- **A4 melonのsecurity-review/capability文書**: 将来のv0.2 plugin/capability設計の参考資料。参照のみで現行の実装はしない。
- **A5 generic screenshot-evidence hooks**: 将来の検証基盤アイデアとして残るが低優先・ユーザー判断案件。A2で導入したのは狭いcompositor-truthスクリーンショットプローブ1本であり、generic hook frameworkと見なしてはいけない。
- **A3 閉じたタブの再開でback/forward履歴を復元できない(2026-12-22撤回)**: ここに記録していた「公開APIが存在しない」判断は、`WKWebView.interactionState`の実機計測で誤りと判明した。現行の実装・測定範囲・caveatは同日のA3撤回エントリと`docs/agent/nsh-webkit-platform.md`を正典とする。

## 2026-12-19: melon由来の明示的不採用・見送り群

以下は検討した上で現時点のorchestration判断として不採用/見送りとするもの。ユーザーの承認済みとは扱わず、ユーザーレビューに委ねる。

- **patient/Close-Anyway型beforeunloadは模倣しない**: melonのような待機型モデルは、MyBroの合成probeでは待っても得られる情報が増えない。現行のfail-open構造は意図的なままとする。再検討トリガ: 待機が情報を増やすようなprobe機構の変化。
- **Web Store/CRX/ネットワーク経由の拡張インストール経路は作らない**。
- **Chromium式のpassword autofill-on-load・passive suggestions・自動saveバナーは入れない**: MyBroのexact-origin・user-invoked・owner-authenticatedなvault設計と衝突する。
- **自動タブアーカイブは入れない**。
- **見送り/範囲外**: Little Arc型peekウィンドウ、タブフォルダ、OpenSearch自動発見、ユーザー編集可能/web優先のショートカット体系、SSHリモートspace、クラウドsync、iOS — スコープ外または哲学的不整合。
- **melonのagent adaptersは直接採用しない**: MyBroはACP-first。

## 2026-12-22: A3撤回 — interactionStateでsleep復帰/閉じたタブ再開の履歴を復元する

旧A3は「`WKWebView.backForwardList`がread-onlyで、履歴をseed/clone/restoreする公開APIがない」という判断だったが、前提確認をやり直したところmacOS 12+の公開プロパティ`WKWebView.interactionState`が該当することが分かった。実装前にObjective-Cの最小実機probeで検証した(macOS 27.2.1 Build 26B131 arm64): loopback HTTP fixtureを3ページ遷移し、opaque state(約1KiB)を取得、元webview破棄後に新規webviewへ設定すると、現在URL(`/3.html`)、2件のback list、`canGoBack`、`goBack`/`goForward`が復元された。scrollはcapture前に1秒のquiet dwellを置いた条件で`scrollY=240`が復元された。fixtureのform input(`draft-probe`)は復元されなかった。

**採用設計**:

- sleepと通常タブcloseに加え、生存するfavorite conversionでも、webview破棄前の確定的な`browserClose`境界でcaptureする。duplicate favoriteに飲み込まれるconversionはentity deathなので保持しない。wake/reopenでは新規webviewの初期load時に1回だけrestoreを試み、restore navigationと通常URL loadが二重に走らないようにする。stateが無い・壊れている・`backForwardList.currentItem`を作れない場合は従来通りURL loadへ落ちる。
- TypeScriptに渡るのはtab id由来のcorrelation keyだけ。opaque bytesはRust側メモリだけに保持し、解釈せず、JavaScript値・Storage・file・logへ出さない。Appleはbyte formatを保証していないので、同一process内のwake/reopen専用であり、アプリ再起動後の履歴復元には使わない。
- メモリ上限は1 state 1MiB、128 states、合計8MiBでoldest-first eviction。stateはsingle-use。closed stack上限25から外れたentry、consumption、entity deletion(通常closeのclosed-stack handoffを除く)、Clear Historyで破棄する。incognitoはTypeScript側で要求しないだけでなく、native側でもcaptureを拒否する。`file:`ページとHTML文字列ページはcapture/restore対象外。
- restoreでも通常load準備(content blocking/user scripts/site permissions、`evaluations.navigated()`、shell file-load marking)を先に実行し、成功時だけURL loadをskipする。corrupt fixtureは通常URL loadにfallbackすることを実機で確認した。

**測定された重要なcaveat**: ページ内の`window.scrollY`はscroll直後に変わるが、UI processのinteraction stateへ入るscroll位置は非同期に追従する。programmatic scrollと同じturnでcaptureしたMyBro harnessでは履歴は復元されてもscrollは0のままだった。1秒待ってcaptureすると240が復元された。したがってinteractionStateのscroll復元は役立つが「直前のscroll位置を保証する機構」ではない。既存のcontinuous scroll reporter + post-load `scrollTo`は残す。form inputはprobe/harnessとも復元されず、復元できるとは書かない。

**証拠**: real webview harness(PHASE2 PASS)で、復元URL・3件履歴・back/forward可否・scrollY=240・load start/completion各1回・page3 fixture requestがsource+restoreの計2回(二重loadなし)・test user scriptがbefore/after各1回・content-blocking canary不到达・goBack/goForward・single-use consumption・corrupt fallback・incognito native refusal・file/HTML exclusionを確認した。headless/Rust testsはkey lifecycle、上限/破棄、privacy seam、永続化strip、wake/reopen prop配線を確認する。単一machine/loopback fixtureの証拠であり、全サイト・全macOS/WebKit版・再起動後復元・form復元を主張しない。

## 2026-12-23: 大規模リファクタリング夜間作業の判断記録

ユーザー指示「既存の負債をすべて解消したい。後方互換性は全無視でいいので、そういうのがあれば削除しておいて」に基づく夜間自律作業。以下の判断を下した。ユーザーレビューに委ねる。

### 後方互換コードの削除(ユーザー明示)

- **persist の v4 セッションマイグレーション削除**: v5 のみが現行 shape。旧形式のストアは読めず初期化される(fail-closed)。テストは削除ではなく新ポリシーへ書き換え。
- **Rust extension store のレコードスキーママイグレーション削除**: serde default は後方互換機構だったので除去。現行スキーマのフィールドを欠くレコードは unreadable となり上書きもされない。**重要な判別**: ロード時に persisted active slot から `unsupported_features` を再計算する処理はマイグレーションではなく通貨性(forward-correctness — ブラウザ進化への追随)なので残置。この判別は `docs/agent/wkwebextension.md` にも記録した。

### 分解の会計原則(正直な報告のため)

抽出による分解は cyclomatic complexity を**保存する**(分配するだけで消えない)。夜間の正直な収支:

- critical 件数 45 → 19、critical の cyclomatic 総量 724 → 270(-63%)
- production(src/)の critical 28 → 2(残: `tree.ts strip` cycl 10, `vaultcapture.ts submitButton` cycl 10)
- findings 総数は 506 → 546 に**増加** — 1つの cycl 47 orchestrator が 14 個の moderate phase 関数になる等、抽出は件数を増やす。件数ではなく critical mass と認知負荷で会計すべき
- 総 cyclomatic は 3133 → 3026(分配が主で、ロジック削除は compat 除去分のみ)

### NSH fragment はマウントされない(実測)

分解中に `<>` fragment root を持つコンポーネントを書いたところ、ヘッドレスト probe アプリで**画面全体が一切レンダリングされない**ことを計測(fragment 内の子も fragment 外の兄弟も layout が null、画面空)。bundler は受理し vnode は構築されるためビルド時には沈黙する。全抽出コンポーネントは単一ルートに修正済み。実測は `docs/agent/nsh-webkit-platform.md` に記録。

### カバレッジ配線の見送り(測定の正直さ)

fallow の CRAP は推定カバレッジゼロのため実質 cyclomatic² として機能していた。`nsh test --coverage` の lcov を istanbul へ変換して配線を試みたが、(a) 関数 hit の二値カバレッジ(1回呼出=100%)になり CRAP を過度に美化する危険、(b) 変換器の loc 対応が未検証、(c) ゲートの意味が変わるためユーザー判断案件、の3理由で**今晩の導入は見送った**。変換の試行は破棄。検証を弱める変更にあたりうるため、夜間自律では判断しない。

### インストーラ間重複は構造的必然

geolocation/notificationshim/vaultcapture/webnav の各 installer は `.toString()` で直列化されて注入されるため、**自己完結性が強制**される。installer 間の boot/ユーティリティ重複は除去すると直列化 artifact が壊れるため、意図的設計として維持。重複のまま baseline に記録。

### lexer 分解のパリティ証明

webnav.test.ts の installer 走査 lexer(tokenize/declaredIdentifiers/freeIdentifiers)を分解するにあたり、新旧実装を4つの実 installer 直列化出力+敵対的入力(regex/division 曖昧性、エスケープ、入れ子関数、catch 束縛)でトークン一致を比較する使い捨て parity テストを実行・合格してから削除した。「動くはず」ではなく「出力が同一」と示すのがこのプロジェクトの分解証拠の水準。

### 残存する負債(次の夜またはユーザー判断)

- ハーネス critical 残: webextension harness(run 22/lifecycle 16/mutation 13x2), popup-matrix(focus 26/close 12), webview harness(Harness JSX 18/vaultProbes 15), mybro-webview.test(22), dnd-hittest(15/12) — 証拠インフラのため順序・タイミング保存の分解コストが高い。webview harness の orchestrator(cycl 47)は分解済み
- webnav lexer 分解の残り critical(scanRegexLiteral/declareVarStatement 11 等)は字句走査の不可分複雑性に近い。これ以上の分割は指標遊戯の領域
- store.ts の high 群(8件) — critical なし。分かりやすい受益があるもののみ抽出すべきだが未着手
- favorites/tabs/browser-window の favicon 3重実装 — fallback glyph が微妙に異なる("?" vs "")ため挙動確定がユーザー判断

## 2026-12-23: リファクタリング第2ラウンドの判断記録(分解終了条件)

第1ラウンドの検証完了後、残存 critical のうち正直に分解できるものへ進んだ。以下の判断を下した。

### 分解したもの(行動保存の証拠つき)

- **popup-matrix harness**: focus round trip を background/attempt/orchestrator の3単位に分離。retry 意味論は厳密に保持した — close phase に到達した attempt のみが最終 close 観測を更新し、invalidate された attempt は continue 前に popup を閉じ、4回の foreground-valid 失敗で同一 detail 付きで throw する。繰り返し出現する key-in-active-app / restored-opener-key の証拠 shape を命名 predicate に統一したところ attempt は cycl 26 → 9 まで低下した。critical mass 38 → 0。
- **webextension mutation measurement**: 証拠収集(probeMutationAftermath)と判定(assertMutationCallEvidence / assertMutationBrowserStateInert)を分離。assertion テキストと証拠 shape はバイト同一。両関数とも critical を脱した。
- **mybro-webview.test driver**: ポーリングループに交絡していた3つの独立刺激チャネル(context menu の PDF 駆動・file-grant ペースト・blank-probe screenshot/ack)を命名関数に分離。反復内のサービス順序・タイムアウト・エラー耐性は完全保持。**cognitive 50 → 6** — ツリー内で最大の認知負荷単位だった。
- **faviconSrcFor**: 3サーフェス(tile/row/drag ghost)で verbatim だった favicon-or-origin-guess 計算のみ共有化。letter 計算は hostOf 経由/直接 URL parse/fallback glyph("?" vs "" vs 空)が**意味論的に異なる意図的分岐**と確定し、サーフェスごとに残置 — 盲目な統一は挙動変更だった。

### 分解しなかったもの(正直な残余とその理由)

- **webextension harness の run(cycl 22)/runLifecyclePhase(cycl 16)**: phase 間が証拠 assembly の戻り値で強結合している(record/installPlan/v1Origin/mutation/secondProbeWeb が最終レポートへ流れる)。抽出は複雑さを消さず配管ノイズへ再配分するだけで、線形証拠スクリプトとしては現状が最も読める形。status.set ラベルが既に phase 区切りとして機能している。**これは時間切れではなく設計判断**。
- **Harness JSX(cycl 16)の composition root**: 独立 probe の条件ゲート集合であり、さらなる分割は指標の再配分のみ。
- **store.ts の high 群(pruneTree, focusedActiveTabId 等)**: 精査の結果、再帰的 tree 正規化と状態機械のガード連という不可分複雑性。14行の pruneTree を分割しても理解は助けられない。
- **dnd-hittest テスト(cycl 15/12, cognitive 0)**: cyclomatic は `?.` チェーンの計測 artifact で、実態は位置的叙事として明快な線形テスト。データ駆動化は叙事の文書価値を損なうため**負債ではない**と確定。
- **lexer 群(scanRegexLiteral 等)**: 文字レベル走査の本質的複雑性。

### 分解の終了条件について

fallow の strict 閾値(cycl 10, カバレッジゼロ推定による CRAP=cycl² 実質)では、6つ以上の独立した証拠ゲートを持つ証拠インフラ関数は構造上 critical を脱しえない。夜間作業の会計原則として、**critical 件数をゼロにすることは目標ではなく、認知負荷の高い絡み合いを正直な単位に分けることが目標**だった。残りの critical はすべて「測定は超過するが分解すると悪化する」カテゴリに到達したため、baseline が設計どおり残余を記録する形で終了とする。

## 2026-12-23: 第3ラウンド — 重複棚卸しと dedupe、および発見した inspect 非対称

clone group 全件棚卸しを行い、偶発的重複3件のみ行動保存で解消した(extension flow ペアの本体共有・drag-dimming predicate の `tabDimmedByDrag` への統一・chrome harness の ExtensionsModule 再宣言の解消)。clone group は夜開始時 40 → 34。

### 発見: update 系拡張フローは Chrome-compat inspect route を通らない

`installPackageFromPathFlow`/`installExtensionFlow` は `inspectAnyPackage`(.crx なら `Extensions.inspectCrx` への dispatch)を使うが、`updatePackageFromPathFlow`/`updateExtensionFlow` は `Extensions.inspect` を直接呼ぶ。つまり **.crx パッケージの update は install 時と異なる検査経路を通る**既存挙動がある。行動変更はリファクタリングの範囲外のため保存し、コード内コメントに記した。意図的か latent な不整合かはユーザー判断案件。

### 棚卸しで除去対象外と確定した重複

- installer 間重複 — `.toString()` 直列化の自己完結性制約(構造的必然)
- vaultcapture 内部の input 走査形 — セキュリティクリティカルな直列化 artifact 内でリスク不見合い
- multiwindow fixture の production 镜像 — fixture の独立性として意図的
- vault シナリオ骨格 — 証拠叙事としての意図的反復

## 2026-12-28: Rust 側も最厳の解析に揃える (clippy 全グループ・cargo-shear・cargo-dupes)

fallow は TS/JS しか見ないため、コードの半分以上を占める `ext/mybro-native` は rustfmt と既定の clippy だけだった。同じ厳しさに揃えた。

- **clippy**: `Cargo.toml` の `[lints]` で `all`/`pedantic`/`nursery`/`cargo` の全グループと rustc の追加 lint、`restriction` からの選抜を有効化。`restriction` 全体は有効にしない(clippy 自身が禁じている。`implicit_return` と `needless_return` のように互いに矛盾する lint を含む)。最厳設定での警告は 1,665 件。985 件を修正し、331 件は下記の採用しない lint の分で、残り 349 件(41 lint)は「Not clean yet」リストに件数つきで `allow` とした。clippy には fallow の baseline に当たる仕組みがないため、このリストが baseline の役目を持つ。減らす一方で、足さない。
- **恒久的に外した lint は6つ**: `redundant_pub_crate`(rustc の `unreachable_pub` と正反対の要求)、`option_if_let_else`(`if let` をクロージャに書き換えさせ、かえって読みにくい)、`semicolon_if_nothing_returned`(`semicolon_outside_block` と矛盾し、`msg_send!` の戻り値型推論も壊す)、`multiple_crate_versions`(推移的依存の重複で、こちらからは直せない)、`unused_async` と `unused_async_trait_impl`(`#[module]` のメソッドは JS 側が await する前提の署名として `async` であり、本体が await しなくても外せない)。
- **結果の破棄は `let _ = ...;` に統一**: `unused_result_ok` を有効にして `.ok();` をやめた。rustc の `unused_results`・`let_underscore_drop` と clippy の `let_underscore_must_use` は、3つ揃うと結果を捨てる手段がなくなるため採用しない。
- **未使用依存は cargo-shear**(cargo-machete ではなく): machete は正規表現、shear は rust-analyzer のパーサで解析し、置き場所違いの依存と未参照ファイルも見る。両者とも `nsh-base` を検出した。ソースから参照がなく、`nsh-platform-macos` 経由で同じ feature のまま入るので削除した。
- **重複は cargo-dupes**(jscpd ではなく): AST を正規化して比較するので識別子違いの重複を拾える(jscpd 65 箇所 2.1% に対し、完全一致 83 グループ 5.2% + 類似 15 グループ 1.1%)。fingerprint による ignore が fallow の baseline と同じ運用になる。0.2 系の新しいツールである点は承知の上の採用で、fingerprint が環境で揺れるようなら件数の上限(`max_exact_duplicates`)に切り替える。

## 2026-12-28: fallow を 4 系に上げ、最厳の設定にし直す

2025-12-10 の「strictest」は fallow 3 の既定に対してのもので、実際には最厳ではなかった。fallow 4.1.0 に上げて設定し直した。

- **重複モードの名前が逆だった**: fallow 3 の `strict` は「完全一致だけを拾う」最も狭いモード(4 系で `exact` に改名)。最も広い `loose`(識別子とリテラルの違いを無視)にし、テストファイルも対象に入れた。検出は 2.2% から 31.9%(1,222 グループ)に増え、全件を baseline に入れた。
- **全ルールを明示的に `error`**: fallow 4 は多くの既定を `warn` か `off` に下げたため、既定に任せず全ルールを列挙した。新しく効くのは `test-only-export`(98)、`low-signal-test`(27)、`constant-parameter`(8) など。既存分は `.fallow-dead-code-baseline.json` に入れた。2025-12-10 の「dead code は baseline なしでゼロ」は、狭義の未使用(ファイル・export・依存)については今も成り立つ。唯一残っていた未使用 export(`src/dnd.ts` の `dragMovers`)は export を外した。
- **テストを test entry として宣言**: fallow に NSH のプラグインはないので、`framework` に `nsh-test` を定義した。`supportEntry` のままだと fallow はテストがどのファイルも覆っていないと見なし(ファイルカバレッジ 0.0%)、CRAP の見積もりも全関数「未テスト」扱いだった。宣言後は shim の4ファイルを除く全ファイルがテストから届くと判定され、health の指摘は 735 から 290 に減った。`untested-file` と `untested-export` も実際に効くゲートになった。
- **`ext/mybro-native` の JS も対象に**: shim(約2,000行)は Rust が `include_str!` で埋め込むだけでどこからも import されないため `dynamicallyLoaded`、テスト用拡張は test entry とした。shim は WebKit の中でしか動かず import できるテストがないので、この4ファイルだけ `untested-file` を外している。
- **全体ゲートを追加**: これまでは `fallow audit` による差分だけだった。`dead-code`・`duplication`・`health` をプロジェクト全体に対して回し、baseline にない指摘と、指摘が消えたのに残っている baseline の両方で落とす(`--fail-on-stale-baseline`)。baseline は減る一方になる。
- **security は差分ゲート**: `fallow security` には baseline がないため、変更行が新しい候補を足したときだけ落とす(`--gate new`)。現時点の候補5件はすべてテスト用 fixture と harness の中(`Math.random` と `postMessage(..., "*")`)。
- **2段階で入れる**: この変更自身が「設定を緩めた」「baseline を増やした」と判定されるため、`weakened-test` は一旦 `warn` とし、`audit.failOnWeakening` と `--fail-on-baseline-growth` は次の変更で有効にする。

### 追記 (同日): 残りのゲートを有効化、重複は baseline をやめて上限に

- `weakened-test` を `error` に、`audit.failOnWeakening` と `--fail-on-baseline-growth` を有効にした。設定を緩める変更と、baseline に行を足す変更は CI で落ちる。
- **重複の baseline ファイルは廃止した**: fallow は重複グループを「正規化した中身 + 出現数」の fingerprint で識別する。重複している5箇所のうち1箇所に1行足すだけで、残りが別の fingerprint で組み直され、重複は増えていないのに「baseline にない指摘 3 件、古い baseline 3 件」で落ちた。行の 31.9% が重複グループに入っている現状では、普通の編集のたびにこれが起きる。代わりに `duplication.threshold`(重複行の割合、32%)を全体の上限とし、変更が足した重複は `fallow audit` が落とす(コピーした関数を足すと両方落ち、上の組み直しではどちらも落ちないことを確認済み)。上限は重複が減るたびに下げる。
- dead-code と health の baseline は、ファイルと名前で識別され行の移動や関数内の編集では動かないので、そのまま使う。

### 追記 (同日): Rust の「Not clean yet」を 349 から 258 に、cargo-dupes も上限方式に

- **52 箇所を修正**: hex 変換の5重複を `crx::hex` に統一、関数途中の入れ子定義を先頭へ、`Option<Option<..>>` だった vault メッセージの解析結果を3値の enum(`Foreign`/`Consumed`/`Capture`)に、examples の `println!` を明示的な `writeln!` に、など。
- **39 箇所は「直すべきでない」と判断して分類し直した**。恒久的にオフ(3 lint、5箇所): `struct_excessive_bools`(`Props` は JS 側の boolean props の写し)、`non_send_fields_in_send_ty`(SAFETY コメントつきの Send ラッパーそのものを指摘する)、`future_not_send`(NSH のファイルダイアログの future は Send ではなく、engine thread で動くので不要)。採用をやめた restriction lint(5 lint、30箇所): `map_err_ignore`(拒否メッセージは固定の利用者向け文言で、原因を意図的に出していない)、`filetype_is_file`、`if_then_some_else_none`、`multiple_inherent_impl`、`use_debug`。rustc の `ffi_unwind_calls`(4箇所)は、Objective-C のメッセージ送信がすべて該当するので外した。理由は `Cargo.toml` に書いてある。
- **`create_dir` は `create_dir_all` に置き換えなかった箇所が1つある**: 展開先フォルダの作成は「既に存在したら失敗する」ことが要件なので、`DirBuilder::new().recursive(false)` で意図を明示した。lint の提案どおりにすると既存フォルダへ書き込めてしまう。
- **cargo-dupes も fingerprint の ignore リストをやめた**: 上の修正で、テスト関数2つと FFI の転送関数2つを編集しただけで fingerprint が変わり、重複は減ったのにゲートが落ちた。fallow と同じ問題なので、グループ数と行の割合の上限(完全一致 82 グループ 5.2%、類似 14 グループ 1.0%)に置き換えた。当初は「編集したら重複を解消させる」意図だったが、名前を分けておくべきテストや署名の違う FFI 関数まで統合を強いるのは害が大きい。

### 追記 (同日): unsafe を 1 操作 1 ブロックに

- `undocumented_unsafe_blocks`・`unnecessary_safety_comment`・`multiple_unsafe_ops_per_block` を有効化した。すべての `unsafe` ブロックは操作を 1 つだけ含み、直前に自分の SAFETY コメントを持つ。62 ブロック (操作 197 個) を分割した。
- **元のブロックの波括弧は、中で名前つきの束縛を作っていて後ろに文が続く場合は残した** (`unsafe {` を `{` にしただけ)。外すと束縛のスコープが関数末尾まで延び、`Retained` の解放や `RefCell` の借用が遅れるため。挙動を変えないことを優先した結果で、素の `{ }` が 7 箇所残っている。
- **SAFETY コメントは操作ごとに書き分けた**。直前の操作と同じ根拠がそのまま当てはまる連続した呼び出しだけ `as above` とし、離れた箇所 (15 行以上) と、メッセージ送信以外の操作 (ポインタの参照外し、Core Foundation や IOKit の呼び出し) には個別の根拠を書いた。
- 分割で `ProtectionSpace` の `authentication_method` と `host` が同じ形の 2 文になり、類似重複が 1 件増えたため、共通部分を `unsafe fn string(&self, selector)` にまとめた。重複の上限は据え置き (完全一致 82 グループ 5.2%、類似 14 グループ 1.0%)。

### 追記 (同日): 値渡しと数値キャスト

- `needless_pass_by_value` と `cast_*` の 4 lint、`case_sensitive_file_extension_comparisons` を有効化した (65 箇所)。残りは 92 箇所 (4 lint)。
- **引数は「使い切るなら値、読むだけなら参照」にそろえた**。ほとんどは参照に変え、呼び出し側の `clone()` が減った。`start_pending_load` だけは逆で、受け取った `record` と `package_dir` を clone して保存していたのを、値渡しのまま move する形に直した。
- **`as` による数値変換をやめ、`try_from` にした**。失敗しうる箇所は失敗の扱いを明示している (CRX ヘッダの長さはエラー、時刻や遅延は上限に飽和)。浮動小数点から整数への変換は標準ライブラリに検査つきの手段がないため、`num-traits` の `cast` を使う。`num-traits` は `rsa` 経由ですでに依存ツリーにあり、新しくビルドされるクレートは増えない。
- **`pack_crx` は `Result` を返す**。長さの変換が失敗しうる形になったのに合わせ、中の `expect` 2 つもエラーに変えた。呼び出し元はテストと `examples/crx-pack.rs` だけ。
- 重複の上限は類似を 14 から 13 グループ、完全一致の割合を 5.2% から 5.1% に下げた。この過程で同じ形だった 2 箇所をまとめている (`crx.rs` と `ext_package.rs` の `refuse`、現在時刻をミリ秒で返す処理を `crate::unix_millis` に)。`Extensions` の各メソッドにあった `blocking(..).await.unwrap_or_else(..)` も `blocking_result` に集約した。
- **ソースマップ除外の `.map` 判定は、意図して大文字小文字を区別したままにした** (`name.as_bytes().ends_with(b".map")`)。lint の提案どおり大文字小文字を無視すると、除外されるファイルが増える方向に挙動が変わるため。

### 追記 (同日): 本番コードから expect をなくす

- `expect_used` を有効化した (36 箇所)。テストは `clippy.toml` で対象外のまま。残りは 56 箇所 (3 lint)。
- **メインスレッドであることの確認は、起点の 1 箇所だけにした**。19 箇所で `MainThreadMarker::new().expect(..)` を呼んでいたのをやめ、`lib.rs` のコンポーネント登録で一度だけ取得する。登録するファクトリは `Rc` で別スレッドへ渡せないので、取得した `MainThreadMarker` を捕まえておけば、以後は型が「メインスレッドで動いている」ことを保証する。そこから `Vault`・`Geolocation`・`WebNotifications` の内部状態と `dialogs` の各関数へ引数で渡す。デリゲートは `self.mtm()`、メインキューに積むクロージャは `dispatch2::run_on_main` から受け取る。登録時にメインスレッドでなかった場合は、パニックせずにログを残して Web ビューを登録しない。
- **ロックの毒化 (poison) では止めず、中身を使い続ける**。対象は撮影世代の表、操作状態の保管、コンテンツブロックの完了待ちで、どれも 1 回の書き込みで完結するため、パニック後も壊れた中間状態にならない。以前は毒化でブラウザごと落ちていた。
- 「必ず成り立つ」前提だった箇所は、成り立たなかったときにエラーを返す形にした (拡張ランタイムが未初期化、WebKit のクラスがない、など)。`WKWebExtension` クラスがない場合は、解析の完了ブロックを「拡張なし」で呼び、通常の読み込み失敗として扱う。

### 追記 (同日): 添字とスライスを検査つきに

- `indexing_slicing` と `string_slice` を有効化した (44 箇所)。本番コードの `x[i]`・`&s[a..b]` は、`get`・`split_once`・`split_at_checked`・スライスパターンに置き換えた。残りは 12 箇所 (`too_many_lines` のみ)。
- **この lint で実際の不具合が 2 件見つかった。**
  - 拡張の API 呼び出しを記録する箇所 (`native_channel.rs`) が、引数の JSON を 160 バイトと 8,192 バイトで切っていた。切る位置が日本語などのマルチバイト文字の途中だとパニックし、Objective-C のコールバック内なのでブラウザごと落ちる。記録が無効な本番でも切る処理は走っていた。文字の境界で切る `prefix` に直し、テストを足した。
  - Chrome 拡張の HTML に shim を差し込む位置 (`ext_prepare.rs`) を、`to_lowercase()` したコピーで探して元の文字列に当てていた。小文字化でバイト数が変わる文字 (例: `İ`) が `<head>` より前にあると、差し込み位置がずれる。バイト位置が変わらない `to_ascii_lowercase()` に直し、テストを足した。
- JSON の `payload["key"] = ..` は、オブジェクトでなければパニックする書き方なので `as_object_mut()` 経由の `insert` にした。

### 追記 (同日): 長すぎる関数を分けて「Not clean yet」を空に

- `too_many_lines` (100 行超) の 12 関数を分けた。これで `Cargo.toml` の「Not clean yet」リストは空になり、節ごと削除した。残る `allow` は理由つきの「Off for good」9 つだけで、`MAX_ALLOWED_LINTS` も 9。計測した 1,665 件のうち 1,295 件を直したことになる。
- 分け方は「検査の順番と結果を変えない」を条件にした。拒否メッセージは最初に当たった検査のものが出るので、`validate_tree` と `validate_tree_chrome` の共通部分 (`read_manifest_head`、`validate_background`、`tree_totals`) も元の順番のまま切り出している。
- 分ける途中で見つけた重複は、その場でまとめた。
  - 拡張の API 呼び出しへの返信は `reply_on_channel` の 1 経路だけにした。`dispatch_message` の末尾に同じ組み立てがもう 1 つあり、そちらにだけ「結果もエラーもない」場合の分岐があったが、到達しない分岐だった。
  - ワーカーが受け取れない接続を待たせる処理 (`hold_for_worker`) が 3 箇所に書かれていた。
  - ポートの状態を表から写し取る処理 (`open_port`) が 2 箇所に書かれていた。
- cargo-dupes の上限は、完全一致を 81 から 80 グループ、5.1% から 4.9% に下げた。

## 2026-12-28: TypeScript の明示的な any をなくす (まず src)

`src` に明示的な `any` が 229 個あった (ガードレールが禁じていたのは `as any` だけ)。全部に型を付けて 0 個にし、ガードレールで `src` の `any` を禁止した。テストと harness にはまだ 336 行に残っており、こちらは上限 (`MAX_TEST_ANY_LINES`) を置いて次の変更で減らす。

- **ページに注入するスクリプトは、型だけを足した**。`installNavBridge` などの 4 つは、コンパイル後の `.toString()` がそのままページに注入される。型を消したあとの JavaScript を変更前と比べ、4 つとも 1 文字も変わっていないことを確かめた (認証情報を扱う `vaultcapture.ts` を含む)。JavaScript を変えずに型が通らない箇所だけ、`as` と `!` を理由つきで使っている。
- **ページから届く値は `unknown` で受け、使う前に確かめる**。`PageMessage` は「JSON のオブジェクト」という型で、各フィールドは `unknown`。これに合わせて挙動が 2 つ変わった。
  - `parsePageMessage` は、オブジェクト以外の JSON (`null`、数値、文字列) を `null` として捨てる。以前はそのまま返し、後段の `m?.type` が結果的に無視していた。
  - 保存データの `searchEngine` と `contentBlocking` は、`normalizePersistedV5` の時点で読めない値を落とす。以前は読み込み時 (`searchEngineIdFrom`) まで素通しで、最終的な設定値は変わらない。
- **`evaluateJavaScript` の応答の `code` と `message` は、文字列のときだけ使う**。以前は真値なら何でも `Error` に渡していた。
- 保存データのタブ本体 (`TabEntity` の各フィールド) は検証していない。以前からそうで、今回は `as` とコメントでその事実を見えるようにしただけ。ここは残る型の穴。
- 型を付ける途中で見つけたものを片付けた: ドラッグ中の並びを作る `previewOrder` の行キーが `tabs.tsx` と `favorites.tsx` に重複していたのを `previewrow.ts` にまとめ、書くだけで読まれない `addrInput` を消した。
- **ファイルを分けた理由は fallow の audit**。500 行を超えるファイルは 5 行までしか伸ばせないので、型の分だけ伸びた 3 つから切り出した: `navpage.ts` (ナビゲーション用スクリプトが読むページの型)、`panels/webview-evaluation.ts` (評価の応答の解釈。`mybro-webview.tsx` は 500 行を下回った)、`previewrow.ts`。インストーラ本体を別ファイルに移す案は、audit が移動先の既存の重複を「新しい重複」と数えるので見送った。4 つのインストーラに共通する起動部分の重複は残っている。
- health の baseline は 253 から 249 に減った。
- Linux では `nsh` が動かないため、型検査は CI が生成した `.nsh/types` を使って `tsc --noEmit` で行った (PR 11 で artifact 化)。テストの実行は CI のみ。

## 2026-12-28: テストと harness の any もなくす

テストと harness に残っていた明示的な `any` 363 個 (336 行) に型を付けて 0 個にした。ガードレールは `src` だけでなく、すべての TypeScript で `any` を禁止する。上限 (`MAX_TEST_ANY_LINES`) は不要になったので消した。

- **テストの挙動は変えていない**。型を付ける作業は、型を消したあとの JavaScript が変更前と同じであることを確かめながら進めた。変わったのは下のフィクスチャの共有と、重複を解くために書き直した数か所 (同じ準備をする 2 つのテストを 1 つのヘルパーにする、並んだ `expect` を 1 つの比較にする) で、ここは CI のテストが確認する。
- **偽物を渡すときは `as unknown as 本物の型`**。メソッドが 2 つしかない偽の webview ref などは、本物の型を満たしていない。`as any` と違い、何の型のふりをしているかが読める。
- **読み戻したレイアウトは `ReadLayout` (`test-persistence-seed.ts`) で読む**。`layout.center.children[0].panels` のように辿るための、全フィールドを持つ読み取り用の型。
- **フィクスチャを `test-fixtures.ts` にまとめた**。タブ (`tabEntity`、`tabAt`)、グループ (`group`)、中央レイアウト (`layoutWith`) は約 25 のテストに同じ定義が散らばっていた。値が違うテストは 1 行で包んで使う。close flow の後始末 (`resetCloseFlowWorld`) なども同様にまとめた。
- **まとめた理由は fallow の audit**。型を付けて `as any` が消えた結果、別々のテストにあった「型あり」と「型なし」の定義や呼び出しが同じ並びになり、audit が 27 グループを新しい重複として落とした。上限や baseline を緩めず、重複そのものを減らして通した。全体の重複は 31.9% から 30.7% (1,220 グループから 1,179 グループ) に減り、`duplication.threshold` を 32 から 31 に下げた。
- **audit の判定についてわかったこと**。新しい重複と数えられるのは「変更で足した行か書き換えた行を含み、かつ変更前の同じ場所に重複グループがなかったもの」。テストは `expect` の行とテストの境目だけで 30 トークンに届くので、1 行書き換えるだけで別ファイルと組になって落ちることがある。`fallow audit --format json` が各グループの `introduced` と各行の `added` を出すので、それを見て該当行だけを直す。
- `src/notificationshim.ts` は型だけを直した: ページが `Event` を消したり差し替えたりできることを型にも書いた (`Event?`)。出力される JavaScript は変わらない。

## 2026-12-28: fallow の棚上げ分を減らす (定数引数と src の複雑度)

fallow の baseline に棚上げしていた既存の指摘のうち、挙動を変えずに直せるものを直した。dead-code は 133 件から 125 件、health は 249 件から 231 件。

- **いつも同じ値しか渡されない引数 8 件をなくした**。`closeOthers` の `source`、`burstWindowAdmission` の上限と窓、`debouncedStorageWriter` の待ち時間、`compactTimestamp` の `now`、`history.ts` の `stringOr` の既定値、`forgetSiteSettings` の `incognito` (誰も渡さないので、その分岐は到達不能だった)、`ensureMainBrowserWindow` の `signals`。最後の 1 つを消すと `createBrowserWindowModel` の `signals` も誰も渡さなくなったので、既存の signal を引き継ぐ仕組みごと消した。
- **複雑度の指摘 18 件を、書き方を単純にして解消した** (13 関数は指摘がなくなり、`tabMovePlacement` は 1 件残る)。ループと `continue` の連なりを `find` や `filter` にする、分岐の中身に名前を付けて関数に出す、の 2 通り。close flow の `probeTargets` と `resolveDeferredCloseTarget` は、タブ 1 つ分の判断を `probeTarget` と `probeDeferred` に出しただけで、判断の順序は変えていない。
- **「グループのアクティブなパネルを key に向けたレイアウトのコピー」が 2 箇所に別々に書かれていた** (`browser-window.tsx` と `store.ts`)。`tree.ts` の `withPanelActivated` にまとめ、`tree.test.ts` を足した。
- **確認方法**。`tree.ts` と `autosleep.ts` は nsh に依存しないので、変更前後の実装に同じ乱数入力を 2 万件ずつ与えて結果が一致することを Linux 上で確かめた。それ以外 (signal に依存する `store.ts`、`closeflow.ts` など) は CI のテストが確認する。
- **直さなかったもの**。
  - `vaultcapture.ts` の 13 関数: 認証情報を扱い、ページに注入されるスクリプトなので、実機の harness なしに書き換えない。
  - 残る 8 関数 (`pressRowTitle`、`finishBatch` など): ほとんどが CRAP スコアだけの指摘で、分岐の数は 8 前後と読みにくくはない。スコアは fallow の推定カバレッジによるもので、指標のために形を変えることはしなかった。
  - 500 行を超えるファイル 9 つ、テスト側の長いテスト、WebKit 内で動く拡張 shim (`mybro-shim-core.js`): 分割や書き換えの効果に対してリスクが大きい。
  - test-only export 98 件と low-signal test 27 件: テスト用フックや、fallow から到達が見えない nsh のアプリ起動テストで、設計どおり。
