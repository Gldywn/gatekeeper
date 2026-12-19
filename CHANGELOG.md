# Changelog

## [1.4.0](https://github.com/Gldywn/gatekeeper/compare/v1.3.1...v1.4.0) (2026-12-19)


### Features

* **app:** add Ask your agent and a first step into permissions ([#191](https://github.com/Gldywn/gatekeeper/issues/191)) ([23e0470](https://github.com/Gldywn/gatekeeper/commit/23e0470dc31341867dbaf17bb7be6b9ca17bffd8))
* **app:** add Gemini Decision and test local model support ([#188](https://github.com/Gldywn/gatekeeper/issues/188)) ([697e896](https://github.com/Gldywn/gatekeeper/commit/697e896a1e9a1066eb9c1fbe3c6f6be366073f11))
* **app:** add table and column permissions for saved connections ([#183](https://github.com/Gldywn/gatekeeper/issues/183)) ([909895c](https://github.com/Gldywn/gatekeeper/commit/909895c876c4e294c6a35225a90acc2fb49845d7))
* **app:** build the Kev helper offline from pinned inputs ([#194](https://github.com/Gldywn/gatekeeper/issues/194)) ([8a34a8f](https://github.com/Gldywn/gatekeeper/commit/8a34a8fee991d46f4915e1c1716999f3aa529eac))
* **app:** bundle the service as a single executable ([#195](https://github.com/Gldywn/gatekeeper/issues/195)) ([9ca1ffe](https://github.com/Gldywn/gatekeeper/commit/9ca1ffea1f556ce09db5e2db05c89294190637d1))
* **app:** check PostgreSQL reads with the selected decision model ([#182](https://github.com/Gldywn/gatekeeper/issues/182)) ([9d6b390](https://github.com/Gldywn/gatekeeper/commit/9d6b3904790b369d6a81fbbb3a8af06af3f1e984))
* **app:** give the agent tools their final names ([#198](https://github.com/Gldywn/gatekeeper/issues/198)) ([e37c131](https://github.com/Gldywn/gatekeeper/commit/e37c131f6758f88c9c45f93932369c8daf779136))
* **app:** install pinned local model files and signed helpers ([#192](https://github.com/Gldywn/gatekeeper/issues/192)) ([7bec5ce](https://github.com/Gldywn/gatekeeper/commit/7bec5ce0163b7fb9fc21e724af15bd073953ff5a))
* **app:** open result rows in a split view ([#201](https://github.com/Gldywn/gatekeeper/issues/201)) ([16e82f2](https://github.com/Gldywn/gatekeeper/commit/16e82f249456cd0fd7ac13b8c77cfe643d1d8db2))
* **app:** review PostgreSQL reads in the unpublished Mac app ([#178](https://github.com/Gldywn/gatekeeper/issues/178)) ([e1fc268](https://github.com/Gldywn/gatekeeper/commit/e1fc268e4080ba898b4f9746c36d357c56abab00))
* **app:** run setup before connecting in the unpublished Mac app ([#179](https://github.com/Gldywn/gatekeeper/issues/179)) ([c4a7f9e](https://github.com/Gldywn/gatekeeper/commit/c4a7f9e95972fc4a441b6992905538d7ca163588))
* **app:** show connection names and add Remember mode ([#185](https://github.com/Gldywn/gatekeeper/issues/185)) ([cdd1954](https://github.com/Gldywn/gatekeeper/commit/cdd1954a0c130356f2583e195b10b748a7a56627))
* **app:** show database logos in connection views ([#196](https://github.com/Gldywn/gatekeeper/issues/196)) ([07641a9](https://github.com/Gldywn/gatekeeper/commit/07641a90a1d99fdffd592f0a819753d73290b663))
* **app:** sign the app inside out with hardened runtime ([#200](https://github.com/Gldywn/gatekeeper/issues/200)) ([c4d51cc](https://github.com/Gldywn/gatekeeper/commit/c4d51ccd0496f00452f68c849123acac554695fc))


### Bug Fixes

* **app:** hold Auto mode reads of opaque built-ins and views ([#189](https://github.com/Gldywn/gatekeeper/issues/189)) ([c5c4ba8](https://github.com/Gldywn/gatekeeper/commit/c5c4ba8604a51d85ee179228301d8cc9b74549cf))
* **app:** isolate service descriptors and retire owned sockets ([#190](https://github.com/Gldywn/gatekeeper/issues/190)) ([54c45d9](https://github.com/Gldywn/gatekeeper/commit/54c45d95f29310c3b24480a88817f77d284a966d))
* **app:** prevent prepared transactions in unpublished Mac reads ([#180](https://github.com/Gldywn/gatekeeper/issues/180)) ([49622f5](https://github.com/Gldywn/gatekeeper/commit/49622f5c1201e460d295bf42a8a5cd7e34bc8209))
* **app:** wait for the relay reference and time the permission test ([#187](https://github.com/Gldywn/gatekeeper/issues/187)) ([fa0e220](https://github.com/Gldywn/gatekeeper/commit/fa0e2203c5296421527d015773e99898e45aba6f))
* **plugin:** fill the available width with the approval panel ([#176](https://github.com/Gldywn/gatekeeper/issues/176)) ([ca42e92](https://github.com/Gldywn/gatekeeper/commit/ca42e9238169e11d907e6b720d133a043040de50))

## [1.3.1](https://github.com/Gldywn/gatekeeper/compare/v1.3.0...v1.3.1) (2026-12-16)


### Features

* **app:** connect PostgreSQL and agents in the unpublished Mac app ([#170](https://github.com/Gldywn/gatekeeper/issues/170)) ([1f17a55](https://github.com/Gldywn/gatekeeper/commit/1f17a5540de9934fed103341beef7bf6a58d8c8a))


### Bug Fixes

* **plugin:** open the next waiting request when execution starts ([#174](https://github.com/Gldywn/gatekeeper/issues/174)) ([59e767d](https://github.com/Gldywn/gatekeeper/commit/59e767d9c103adfba41ecd831bfbf48325e47cb4))
* **plugin:** soften panel text and quiet the version indicator ([#172](https://github.com/Gldywn/gatekeeper/issues/172)) ([2595e91](https://github.com/Gldywn/gatekeeper/commit/2595e9173097bbbf9440422044854b26b9aaebed))


### Miscellaneous Chores

* release 1.3.1 ([#175](https://github.com/Gldywn/gatekeeper/issues/175)) ([fb5181f](https://github.com/Gldywn/gatekeeper/commit/fb5181f2ae9c0f66eab5b9c2d4b09a49a49d92f1))

## [1.3.0](https://github.com/Gldywn/gatekeeper/compare/v1.2.0...v1.3.0) (2026-12-16)


### Features

* **app:** fit the unpublished Mac window and fold Connections ([#166](https://github.com/Gldywn/gatekeeper/issues/166)) ([6dc195a](https://github.com/Gldywn/gatekeeper/commit/6dc195a4fbd661ae1d1d966f254e852d5e4d4cdf))
* **app:** launch the unpublished Mac app in one local window ([#157](https://github.com/Gldywn/gatekeeper/issues/157)) ([c66eb8c](https://github.com/Gldywn/gatekeeper/commit/c66eb8c6dc513e303aba47f4c160cf93a6b61ae0))
* **app:** reveal the unpublished Mac app when its views are ready ([#167](https://github.com/Gldywn/gatekeeper/issues/167)) ([e872ba4](https://github.com/Gldywn/gatekeeper/commit/e872ba4268edc08b2d28e1961ee0bd6f9f561057))
* **app:** show the empty queue and verify the unpublished Mac app ([#158](https://github.com/Gldywn/gatekeeper/issues/158)) ([cb70c02](https://github.com/Gldywn/gatekeeper/commit/cb70c0216de0127a2d2637ab7ea8e67ce6399fd8))
* close three host contract gaps for hosts other than Beekeeper ([#119](https://github.com/Gldywn/gatekeeper/issues/119)) ([7324c74](https://github.com/Gldywn/gatekeeper/commit/7324c7479f986196b2eac5e7854f60caaacc1ead))
* keep a plugin and a server one minor apart compatible ([#120](https://github.com/Gldywn/gatekeeper/issues/120)) ([eca49d5](https://github.com/Gldywn/gatekeeper/commit/eca49d509cca188efbda6d08248abd9da82118a6))
* **landing:** announce Gatekeeper for Mac and add a waitlist ([#143](https://github.com/Gldywn/gatekeeper/issues/143)) ([cc10fbb](https://github.com/Gldywn/gatekeeper/commit/cc10fbbe63476982b78f5a02d348a3065f2369f7))
* **landing:** ask which systems and databases to support next ([#164](https://github.com/Gldywn/gatekeeper/issues/164)) ([3a00d2f](https://github.com/Gldywn/gatekeeper/commit/3a00d2fcd7f21ed5cee45401b76683431b521d38))
* **landing:** measure section views and usability events ([#156](https://github.com/Gldywn/gatekeeper/issues/156)) ([2a33563](https://github.com/Gldywn/gatekeeper/commit/2a335635dd720102d52b469608435efa781b1f6f))
* **landing:** move Mac below Install and link it in the menu ([#154](https://github.com/Gldywn/gatekeeper/issues/154)) ([bec65e9](https://github.com/Gldywn/gatekeeper/commit/bec65e95a64044278a918c0b207323bec75364b1))
* **landing:** refresh Studio visuals and widen the Mac preview ([#161](https://github.com/Gldywn/gatekeeper/issues/161)) ([c28d7a9](https://github.com/Gldywn/gatekeeper/commit/c28d7a94a30dabfeb57f6d20c5a78d580f457f8f))
* **plugin:** announce Gatekeeper for Mac in Beekeeper Studio ([#155](https://github.com/Gldywn/gatekeeper/issues/155)) ([256afba](https://github.com/Gldywn/gatekeeper/commit/256afba7ffa2f3bf1dcb49eb858a0277f029623e))
* **plugin:** badge the access button when a request needs a mode ([#122](https://github.com/Gldywn/gatekeeper/issues/122)) ([6589f5e](https://github.com/Gldywn/gatekeeper/commit/6589f5e6852def5b14b078fea64848cc67adfe52))
* **plugin:** hold Run until an overflowing statement's end is read ([#121](https://github.com/Gldywn/gatekeeper/issues/121)) ([919f440](https://github.com/Gldywn/gatekeeper/commit/919f440212f6f311e9ab587aa66314605331db96))
* **plugin:** invite paired users to shape Gatekeeper for Mac ([#165](https://github.com/Gldywn/gatekeeper/issues/165)) ([fd4d096](https://github.com/Gldywn/gatekeeper/commit/fd4d096434e93bd61c4fd68f956de7b8e3315022))
* **plugin:** refine approvals and tighten history rows ([#152](https://github.com/Gldywn/gatekeeper/issues/152)) ([db45ff8](https://github.com/Gldywn/gatekeeper/commit/db45ff8dff235454b8b0ef4530b93d762a50c8c7))
* **server:** add an unpublished shared Beekeeper service ([#136](https://github.com/Gldywn/gatekeeper/issues/136)) ([a86dc0d](https://github.com/Gldywn/gatekeeper/commit/a86dc0da2532272ef7f294741116105711f24179))
* **server:** add unpublished HTTP and native relay transports ([#130](https://github.com/Gldywn/gatekeeper/issues/130)) ([2ec84ba](https://github.com/Gldywn/gatekeeper/commit/2ec84ba7750796741978dcc3227087c91ee87acc))
* **server:** authenticate unpublished HTTPS and relay transports ([#132](https://github.com/Gldywn/gatekeeper/issues/132)) ([fc02de9](https://github.com/Gldywn/gatekeeper/commit/fc02de93b2377b7ef0f564f97eeb5731672d91f6))
* **server:** bind unpublished service sessions to their access ([#134](https://github.com/Gldywn/gatekeeper/issues/134)) ([5b8009d](https://github.com/Gldywn/gatekeeper/commit/5b8009d23d8a7ada5e0cad2292ca838766376cb5))
* **server:** isolate the unpublished standalone app service ([#144](https://github.com/Gldywn/gatekeeper/issues/144)) ([6bde309](https://github.com/Gldywn/gatekeeper/commit/6bde3094776895a0a8efda5a5cb10d67245530dd))
* **server:** manage access to the unpublished app service ([#147](https://github.com/Gldywn/gatekeeper/issues/147)) ([83929ac](https://github.com/Gldywn/gatekeeper/commit/83929ac50a55f9e89331732aad540ac3d749095a))
* **server:** manage database grants in the unpublished app ([#153](https://github.com/Gldywn/gatekeeper/issues/153)) ([4327428](https://github.com/Gldywn/gatekeeper/commit/43274286345f14a4936d0fb88528117975ff51a5))
* **server:** queue targeted queries in the unpublished app ([#150](https://github.com/Gldywn/gatekeeper/issues/150)) ([aac14f9](https://github.com/Gldywn/gatekeeper/commit/aac14f953d9a922b9e8d1c8f3bfea77fce7361d1))
* **server:** share the queue and broker across MCP sessions ([#128](https://github.com/Gldywn/gatekeeper/issues/128)) ([be0d202](https://github.com/Gldywn/gatekeeper/commit/be0d202dd80f13e7c572fdb158a348c278fd2744))
* tell the agent when its gatekeeper skill is out of date ([#115](https://github.com/Gldywn/gatekeeper/issues/115)) ([2730de3](https://github.com/Gldywn/gatekeeper/commit/2730de39276e7f19f643b3e692ae80a47bc0a6f4))


### Bug Fixes

* **docs:** allow the better-sqlite3 install script in npx launches ([#148](https://github.com/Gldywn/gatekeeper/issues/148)) ([c06ec6f](https://github.com/Gldywn/gatekeeper/commit/c06ec6fa235e1e29ce48c3c195da0b6b2ef3b567))
* **landing:** keep the Audit Trail export dialog inside its frame ([#163](https://github.com/Gldywn/gatekeeper/issues/163)) ([639f3a0](https://github.com/Gldywn/gatekeeper/commit/639f3a0c9087a1a360f4965fc6e609e5b4c9a86e))
* **landing:** let the waitlist load on Vercel ([#145](https://github.com/Gldywn/gatekeeper/issues/145)) ([8fe2476](https://github.com/Gldywn/gatekeeper/commit/8fe2476d69c6898bb31dd05c664b9d08cdeabe48))
* **landing:** verify waitlist signups before writing to Blob ([#149](https://github.com/Gldywn/gatekeeper/issues/149)) ([323f51d](https://github.com/Gldywn/gatekeeper/commit/323f51ddd497f5a59f8e7f05d6e51d423039e54e))
* **plugin:** describe both possible outcomes of an upsert ([#126](https://github.com/Gldywn/gatekeeper/issues/126)) ([5549d66](https://github.com/Gldywn/gatekeeper/commit/5549d66d1fc864939785b9b22f16f40c9057d55d))
* **plugin:** describe upserts from the parsed statement ([#125](https://github.com/Gldywn/gatekeeper/issues/125)) ([5863033](https://github.com/Gldywn/gatekeeper/commit/5863033335041b7af48305255afebc903a77488e))
* **plugin:** escape agent text in the Markdown exports ([#118](https://github.com/Gldywn/gatekeeper/issues/118)) ([8d0bd12](https://github.com/Gldywn/gatekeeper/commit/8d0bd12e23c90ef3f82d2d95bdd971a2fd196012))
* **plugin:** hold approval until the end of the SQL is visible ([#127](https://github.com/Gldywn/gatekeeper/issues/127)) ([73fd145](https://github.com/Gldywn/gatekeeper/commit/73fd145337f9fdaa4794caeb2eb18f26219140cc))
* **plugin:** keep SQL comment tails on one line in audit exports ([#124](https://github.com/Gldywn/gatekeeper/issues/124)) ([39c6e96](https://github.com/Gldywn/gatekeeper/commit/39c6e9688291ba075f658053de679c249b79f0ec))
* **plugin:** share one message for Gatekeeper version mismatches ([#137](https://github.com/Gldywn/gatekeeper/issues/137)) ([666e205](https://github.com/Gldywn/gatekeeper/commit/666e205ab7d35060aa0eeaeb2fa4aa76605cfdc8))
* **plugin:** show SQL along each engine's lexing, keep RTL in order ([#123](https://github.com/Gldywn/gatekeeper/issues/123)) ([e9e8289](https://github.com/Gldywn/gatekeeper/commit/e9e82896b3fc1697c9427d78683c308e7b721aae))
* **skills:** keep MCP settings private and verify pairing links ([#151](https://github.com/Gldywn/gatekeeper/issues/151)) ([918a59d](https://github.com/Gldywn/gatekeeper/commit/918a59d1772c9ebf2dc2a7a3db1984de650698a1))


### Performance Improvements

* move result and history cleanup off the queue path ([#131](https://github.com/Gldywn/gatekeeper/issues/131)) ([99b12ff](https://github.com/Gldywn/gatekeeper/commit/99b12ff21cc4078512dcf16b90b972a8138f5a4e))
* wake waiting tools when a queue decision commits ([#133](https://github.com/Gldywn/gatekeeper/issues/133)) ([a26db62](https://github.com/Gldywn/gatekeeper/commit/a26db6207bc9f47c57a97a1bcdbaf23517fbc885))

## [1.2.0](https://github.com/Gldywn/gatekeeper/compare/v1.1.0...v1.2.0) (2026-12-09)


### Features

* keep Auto mode on beside Write and Destructive ([#114](https://github.com/Gldywn/gatekeeper/issues/114)) ([b025b66](https://github.com/Gldywn/gatekeeper/commit/b025b66007f5a36c81be2e57016e79f683e58974))
* list the server on the official MCP Registry ([#112](https://github.com/Gldywn/gatekeeper/issues/112)) ([efa9a86](https://github.com/Gldywn/gatekeeper/commit/efa9a867c2a08f569adcd33f95cb7adc486dea5e))
* serve one active host at a time under a broker host lease ([#103](https://github.com/Gldywn/gatekeeper/issues/103)) ([59cadd2](https://github.com/Gldywn/gatekeeper/commit/59cadd2eda760cb916050b0288677e0011fc7fdc))


### Bug Fixes

* **landing:** keep the plugin demo inside the home page ([#104](https://github.com/Gldywn/gatekeeper/issues/104)) ([27e1c70](https://github.com/Gldywn/gatekeeper/commit/27e1c70d4c292538b394d7865cee21a91faa10e6))
* **landing:** serve the demo's PostgreSQL grammar instead of a 404 ([#107](https://github.com/Gldywn/gatekeeper/issues/107)) ([795b52d](https://github.com/Gldywn/gatekeeper/commit/795b52dd7c93fcef0dde422381391ddd9e09ca9e))
* name the requestId that submit_query returns ([#97](https://github.com/Gldywn/gatekeeper/issues/97)) ([b987999](https://github.com/Gldywn/gatekeeper/commit/b987999a06c59e3a1b2f1c73f199cb1f119e3b3d))
* **plugin:** lay out SQL without changing any value ([#110](https://github.com/Gldywn/gatekeeper/issues/110)) ([72b503d](https://github.com/Gldywn/gatekeeper/commit/72b503dc4399134e69af2746601a9a477df4d20c))
* **plugin:** mark every hidden character in the SQL the human reads ([#111](https://github.com/Gldywn/gatekeeper/issues/111)) ([c2cc45d](https://github.com/Gldywn/gatekeeper/commit/c2cc45ddbe5b3cee59d5b6332e57af96fb3c0eb6))
* **plugin:** run an unread statement on two clicks ([#106](https://github.com/Gldywn/gatekeeper/issues/106)) ([e94daf5](https://github.com/Gldywn/gatekeeper/commit/e94daf56924550c38c527f7e2a23503ea466ddf3)), closes [#86](https://github.com/Gldywn/gatekeeper/issues/86)
* **plugin:** say what to check when no server answers ([#100](https://github.com/Gldywn/gatekeeper/issues/100)) ([c7dc9f3](https://github.com/Gldywn/gatekeeper/commit/c7dc9f3418a4352c79651571c872c1f35a15363b))
* **plugin:** show and copy the SQL with its own line endings ([#108](https://github.com/Gldywn/gatekeeper/issues/108)) ([5f9e53f](https://github.com/Gldywn/gatekeeper/commit/5f9e53f3614a9ae6a8c4bc3a4d2230a622070c62))
* **plugin:** stop guessing the class of a statement no parser reads ([#102](https://github.com/Gldywn/gatekeeper/issues/102)) ([9cddefd](https://github.com/Gldywn/gatekeeper/commit/9cddefdbf86c8a479012c6cea3b35155cc8101e3)), closes [#86](https://github.com/Gldywn/gatekeeper/issues/86)
* **server:** keep agents waiting while the plugin can still approve ([#105](https://github.com/Gldywn/gatekeeper/issues/105)) ([b8468c4](https://github.com/Gldywn/gatekeeper/commit/b8468c4ce90e10b7e82651864ba0e5d4b319ccdf))

## [1.1.0](https://github.com/Gldywn/gatekeeper/compare/v1.0.0...v1.1.0) (2026-11-30)


### Features

* slim install-gatekeeper, drop update-gatekeeper, link-only pairing ([#91](https://github.com/Gldywn/gatekeeper/issues/91)) ([5859d3c](https://github.com/Gldywn/gatekeeper/commit/5859d3c005a2086d81fdcfb5814b6cb598222254))


### Bug Fixes

* **dev:** isolate agent sessions outside the primary checkout ([#93](https://github.com/Gldywn/gatekeeper/issues/93)) ([8f2024e](https://github.com/Gldywn/gatekeeper/commit/8f2024e5e782359a6eb4418be963499490047bd6))

## [1.0.0](https://github.com/Gldywn/gatekeeper/compare/v0.3.1...v1.0.0) (2026-11-24)


### Features

* add a local query load check before approval ([#55](https://github.com/Gldywn/gatekeeper/issues/55)) ([fffef82](https://github.com/Gldywn/gatekeeper/commit/fffef82446bbf2d9b9cfeeeb22eb8dcfdd5e3ec6))
* advance to the next request and ring only when a human is needed ([#64](https://github.com/Gldywn/gatekeeper/issues/64)) ([7f7a606](https://github.com/Gldywn/gatekeeper/commit/7f7a60686844fd3bd3eae8ef78081c5b22e950f6))
* **auto:** drop Jev's read_only check from Auto mode ([#47](https://github.com/Gldywn/gatekeeper/issues/47)) ([9766bd8](https://github.com/Gldywn/gatekeeper/commit/9766bd8d300e72ed90460862f7fd55ff87a9e6d4))
* **auto:** let bare names reach Jev and keep hold reasons precise ([#62](https://github.com/Gldywn/gatekeeper/issues/62)) ([8dbf621](https://github.com/Gldywn/gatekeeper/commit/8dbf621b22e6026bae1a5e239c777b8979a37277))
* bound get_schema and report schema gaps ([#48](https://github.com/Gldywn/gatekeeper/issues/48)) ([157a3dd](https://github.com/Gldywn/gatekeeper/commit/157a3dd642c3196c9ba377950d6652f7afd0b682))
* bring Beekeeper forward when a notification is clicked ([#46](https://github.com/Gldywn/gatekeeper/issues/46)) ([0adf17a](https://github.com/Gldywn/gatekeeper/commit/0adf17aeac2050b3820797748697ff0c8094cea5))
* choose Auto mode's evaluator and say why it held a read ([#81](https://github.com/Gldywn/gatekeeper/issues/81)) ([15e2376](https://github.com/Gldywn/gatekeeper/commit/15e23763d9be3b86fd4da41df9069ec76d6d0b92))
* **dev:** switch the agents' MCP server on dev:link ([#78](https://github.com/Gldywn/gatekeeper/issues/78)) ([879cd10](https://github.com/Gldywn/gatekeeper/commit/879cd10295bb783d1fa9f694bd67727ef3045b77))
* keep approved results encrypted, one history for both lists ([#67](https://github.com/Gldywn/gatekeeper/issues/67)) ([1b4197e](https://github.com/Gldywn/gatekeeper/commit/1b4197ed77b04a120d8b0347ca0aaaf514c70b70))
* let Auto mode run heavy reads it clears ([#79](https://github.com/Gldywn/gatekeeper/issues/79)) ([535e28a](https://github.com/Gldywn/gatekeeper/commit/535e28a0c72672149d5f219dc382b111cd6b0ced))
* page the Audit Trail and stop it querying the connected database ([#50](https://github.com/Gldywn/gatekeeper/issues/50)) ([3966a07](https://github.com/Gldywn/gatekeeper/commit/3966a077f9b2180898354c38d1f756319248769c))
* **plugin:** check the database connection live in the header ([#53](https://github.com/Gldywn/gatekeeper/issues/53)) ([6bce327](https://github.com/Gldywn/gatekeeper/commit/6bce327493d86e8342ba7d8b546ed8dafc5fd59c))
* **plugin:** enlarge a result's rows over the whole tab ([#66](https://github.com/Gldywn/gatekeeper/issues/66)) ([7bd0a75](https://github.com/Gldywn/gatekeeper/commit/7bd0a75cfd89b1fac7996db84a92480d78e8de8b))
* **plugin:** export the whole Audit Trail by period or chosen days ([#63](https://github.com/Gldywn/gatekeeper/issues/63)) ([947fb6c](https://github.com/Gldywn/gatekeeper/commit/947fb6c1f1c2d8160a75b7616858989cdfcd70a3))
* **plugin:** flag only what a statement returns to the agent ([#71](https://github.com/Gldywn/gatekeeper/issues/71)) ([4cb2f3c](https://github.com/Gldywn/gatekeeper/commit/4cb2f3c5d6fd80f017d74bfce4af367713f8c8ca))
* **plugin:** parse SQL with each engine's own grammar, PostgreSQL first ([#73](https://github.com/Gldywn/gatekeeper/issues/73)) ([524d1f4](https://github.com/Gldywn/gatekeeper/commit/524d1f4aa1bb42fa7a676250c9474a23aeadf210))
* **plugin:** review requests in an in-page Inbox instead of pop-ups ([#59](https://github.com/Gldywn/gatekeeper/issues/59)) ([e03283e](https://github.com/Gldywn/gatekeeper/commit/e03283eaeda09904a9b397e86ddd6018b7af9e36))
* **plugin:** rework the header status glyphs ([#57](https://github.com/Gldywn/gatekeeper/issues/57)) ([84eec51](https://github.com/Gldywn/gatekeeper/commit/84eec51f61bc0385f3e057db329bc1faebfd12d4))
* **plugin:** stop a running query from its card ([#52](https://github.com/Gldywn/gatekeeper/issues/52)) ([e7c0fe2](https://github.com/Gldywn/gatekeeper/commit/e7c0fe22992359e4b693fbcfa96d75b8ce63604a))
* **plugin:** turn Auto-deny heavy queries off by default ([#75](https://github.com/Gldywn/gatekeeper/issues/75)) ([08375f0](https://github.com/Gldywn/gatekeeper/commit/08375f0d2f6cb4c6acb1ccacb331098449ee88f1))
* **server:** play a distinct sound when Auto mode approves a query ([#49](https://github.com/Gldywn/gatekeeper/issues/49)) ([8f49d1d](https://github.com/Gldywn/gatekeeper/commit/8f49d1dea587b1b85415890e294b6e1c85984269))
* show plugin and server versions with update guidance ([#51](https://github.com/Gldywn/gatekeeper/issues/51)) ([f3de54c](https://github.com/Gldywn/gatekeeper/commit/f3de54c702f3b08940001a950afd35fb5abaa5d7))
* take Auto mode out of beta ([#77](https://github.com/Gldywn/gatekeeper/issues/77)) ([b5565e5](https://github.com/Gldywn/gatekeeper/commit/b5565e550b410893fd3632b50dd3bebf7f27fd49))


### Bug Fixes

* **dev:** keep the dev server in charge of the broker port ([#56](https://github.com/Gldywn/gatekeeper/issues/56)) ([71edcf7](https://github.com/Gldywn/gatekeeper/commit/71edcf7219daab674d0804a63d4716d4056993a2))
* **plugin:** give every block of the pending card the pane's full width ([#69](https://github.com/Gldywn/gatekeeper/issues/69)) ([336909c](https://github.com/Gldywn/gatekeeper/commit/336909c773ba2d3bb2b263c3a9f767ee42eac79e))
* **plugin:** keep no rows, and say why, where Beekeeper has no Web Crypto ([#72](https://github.com/Gldywn/gatekeeper/issues/72)) ([3b336da](https://github.com/Gldywn/gatekeeper/commit/3b336dac0f00df9e4ea30739e667cd1f7f1da789))
* **plugin:** make the untested-engine notice a modal dialog ([#61](https://github.com/Gldywn/gatekeeper/issues/61)) ([0fa69d2](https://github.com/Gldywn/gatekeeper/commit/0fa69d283ea4f4c653be76592336a903d3f3fe79))
* ring only when a human is needed, and double the reminder ([#76](https://github.com/Gldywn/gatekeeper/issues/76)) ([9615d84](https://github.com/Gldywn/gatekeeper/commit/9615d842ce14f743ae0d5e9bef41b4b642e44660))
* **server:** create the notifier build temp dir under TMPDIR ([#83](https://github.com/Gldywn/gatekeeper/issues/83)) ([84a83c0](https://github.com/Gldywn/gatekeeper/commit/84a83c0cf4fc60c0ae62befe5c4e912d72484649))
* **server:** guard the result sweep against JSON SQLite cannot parse ([#68](https://github.com/Gldywn/gatekeeper/issues/68)) ([8e166c8](https://github.com/Gldywn/gatekeeper/commit/8e166c8d40966ed11c69225405adafd38a6e6b5b))
* stop stale Gatekeeper servers on dev unlink and update ([#44](https://github.com/Gldywn/gatekeeper/issues/44)) ([5f5a0e4](https://github.com/Gldywn/gatekeeper/commit/5f5a0e4a968078f1585276a81c5588fee66c9570))
* stop the execution gate reading past text it cannot delimit ([#70](https://github.com/Gldywn/gatekeeper/issues/70)) ([7cdff6b](https://github.com/Gldywn/gatekeeper/commit/7cdff6b8f86eb8c58827b827ad6c4587d407b5f4))


### Documentation

* say Release-As must end the squash message ([#85](https://github.com/Gldywn/gatekeeper/issues/85)) ([b6f0154](https://github.com/Gldywn/gatekeeper/commit/b6f0154c7e9c2269351b1721931221287bf381e9))

## [0.3.1](https://github.com/Gldywn/gatekeeper/compare/v0.3.0...v0.3.1) (2026-09-23)


### Bug Fixes

* **release:** sync skill versions with repo releases ([#42](https://github.com/Gldywn/gatekeeper/issues/42)) ([6ed2696](https://github.com/Gldywn/gatekeeper/commit/6ed2696f4d49c8f6ddc3dc6cc20cdd684bda140c))

## [0.3.0](https://github.com/Gldywn/gatekeeper/compare/v0.2.0...v0.3.0) (2026-09-23)


### Features

* add Auto mode beta with guarded read approval ([#41](https://github.com/Gldywn/gatekeeper/issues/41)) ([9bae822](https://github.com/Gldywn/gatekeeper/commit/9bae8227c9b0443a59e8a17daf11b5caa4dcc49d))


### Bug Fixes

* **plugin:** flag output names from RETURNING and relation column lists ([#36](https://github.com/Gldywn/gatekeeper/issues/36)) ([f4bf103](https://github.com/Gldywn/gatekeeper/commit/f4bf1031d1c19f4faee28923e650dd9b953d37d0))
* **plugin:** flag sensitive literals assigned by a write ([#37](https://github.com/Gldywn/gatekeeper/issues/37)) ([b7c03b3](https://github.com/Gldywn/gatekeeper/commit/b7c03b30efb8fb63f593d083317061f31ad36f91))
* **plugin:** flag sensitive literals through a wrapped column ([#39](https://github.com/Gldywn/gatekeeper/issues/39)) ([8005978](https://github.com/Gldywn/gatekeeper/commit/80059786832285896f65ac9c5316a55d1b5358b1))
* **plugin:** flag sensitive output aliases in the schema annotation ([#34](https://github.com/Gldywn/gatekeeper/issues/34)) ([1b04715](https://github.com/Gldywn/gatekeeper/commit/1b04715848d405faf556bdc541cb2b03b15c4fc7))
* **plugin:** flag the keys read through a JSON accessor ([#35](https://github.com/Gldywn/gatekeeper/issues/35)) ([52292fd](https://github.com/Gldywn/gatekeeper/commit/52292fd95955557fdfbf6aacefc24f7892fd1fd3))
* **plugin:** name the SELECT INTO and CREATE VIEW write target ([#38](https://github.com/Gldywn/gatekeeper/issues/38)) ([87344ff](https://github.com/Gldywn/gatekeeper/commit/87344ffdcdeb922ec8ec6cc5d221e80c9ce27b0b))
* **skills:** clear dist before unzip so plugin upgrades fully replace the old build ([#33](https://github.com/Gldywn/gatekeeper/issues/33)) ([64862b4](https://github.com/Gldywn/gatekeeper/commit/64862b42626773ac0fda299e389c1148fdcd6864))

## [0.2.0](https://github.com/Gldywn/gatekeeper/compare/v0.1.1...v0.2.0) (2026-08-28)


### Features

* **landing:** add a coming soon teaser banner ([#15](https://github.com/Gldywn/gatekeeper/issues/15)) ([3c462cc](https://github.com/Gldywn/gatekeeper/commit/3c462cc6c86b6ea4ee0a688925fedc312e6e8969))
* **landing:** add a privacy note to the footer ([#23](https://github.com/Gldywn/gatekeeper/issues/23)) ([7aa16d4](https://github.com/Gldywn/gatekeeper/commit/7aa16d4e9e272a0603dde6639666eab52c833b4e))
* **landing:** add Open Graph and Twitter card metadata ([#14](https://github.com/Gldywn/gatekeeper/issues/14)) ([ef1bdeb](https://github.com/Gldywn/gatekeeper/commit/ef1bdebc58a95a47195a5f700863762a3073fed7))
* **landing:** add the demo video with a cinema lightbox ([#13](https://github.com/Gldywn/gatekeeper/issues/13)) ([706337b](https://github.com/Gldywn/gatekeeper/commit/706337bf7836787ab69df220508515f32d35eefb))
* **landing:** add Vercel Web Analytics and Speed Insights ([#25](https://github.com/Gldywn/gatekeeper/issues/25)) ([3e3feb7](https://github.com/Gldywn/gatekeeper/commit/3e3feb73814368ee55070bafc4801aa24b71515e))
* **landing:** auto-advance the Oversight tabs and refresh the tiles ([#16](https://github.com/Gldywn/gatekeeper/issues/16)) ([e603d98](https://github.com/Gldywn/gatekeeper/commit/e603d98e90a9ac7dbed69f03ef5161945a1befcc))
* **landing:** redesign the demo music credit as an info popover ([#26](https://github.com/Gldywn/gatekeeper/issues/26)) ([5862ae8](https://github.com/Gldywn/gatekeeper/commit/5862ae83aa5a76af95266c93845312e6ff180b42))
* report how many rows an approved write changed ([#11](https://github.com/Gldywn/gatekeeper/issues/11)) ([8363aeb](https://github.com/Gldywn/gatekeeper/commit/8363aebf84418f011816e57408e29e446c22fc86))


### Bug Fixes

* **plugin:** drop engine catalogs from the schema sent to agents ([#10](https://github.com/Gldywn/gatekeeper/issues/10)) ([6d1a138](https://github.com/Gldywn/gatekeeper/commit/6d1a138187074fb8dae74bc118b911d8141f04a5))

## [0.1.1](https://github.com/Gldywn/gatekeeper/compare/v0.1.0...v0.1.1) (2026-08-20)


### Documentation

* explain how to force a release version ([#5](https://github.com/Gldywn/gatekeeper/issues/5)) ([0245310](https://github.com/Gldywn/gatekeeper/commit/0245310e14fb74700d66812e518b3a932273577a))

## [0.1.0](https://github.com/Gldywn/gatekeeper/compare/v0.0.1...v0.1.0) (2026-08-20)


### Features

* pair the plugin with a 6-digit code instead of a copied token ([46159d7](https://github.com/Gldywn/gatekeeper/commit/46159d776b4ac56498da842ec8d9059ce8412e46))
* **server:** add a signed macOS notification helper ([79fee3b](https://github.com/Gldywn/gatekeeper/commit/79fee3b14a4856978d282e58247b9c0512adc19f))
* **server:** alert the human when a new proposal arrives ([bd97131](https://github.com/Gldywn/gatekeeper/commit/bd97131caea063f86dff3c80a4c2d24801a2da25))
* **server:** carry the waiting contract in MCP instructions and tools ([b7fa2d0](https://github.com/Gldywn/gatekeeper/commit/b7fa2d03a0f921902d936da7ee9ade0f62935ef5))
* **server:** report the settled state on a refused lease renewal ([a437d26](https://github.com/Gldywn/gatekeeper/commit/a437d26200df73bf8dd075cfe8f8557a72f6d4a8))


### Bug Fixes

* **plugin:** stop losing the record of a query that already ran ([36b7403](https://github.com/Gldywn/gatekeeper/commit/36b740369fe855c271ddda2ffad526bbb20c6d6b))
* **server:** build the notification helper with the package, and say when it is missing ([f04e6a9](https://github.com/Gldywn/gatekeeper/commit/f04e6a94f517d04109f590f885f889f57c78e1e1))
