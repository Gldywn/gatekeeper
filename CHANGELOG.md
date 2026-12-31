# Changelog

## [1.4.0](https://github.com/Gldywn/gatekeeper/compare/v1.3.1...v1.4.0) (2026-12-31)


### Features

* **app:** add a daily version ping and opt-in usage statistics ([#209](https://github.com/Gldywn/gatekeeper/issues/209)) ([6c3f5ed](https://github.com/Gldywn/gatekeeper/commit/6c3f5ed78dd1ef63556dba67a7442d7df0bb3df2))
* **app:** add a read-only schema map and reorderable tabs ([#303](https://github.com/Gldywn/gatekeeper/issues/303)) ([a32851d](https://github.com/Gldywn/gatekeeper/commit/a32851d85115e830f416a53fe097981c2bc768d5))
* **app:** add a TLS mode that encrypts without checking the server ([#268](https://github.com/Gldywn/gatekeeper/issues/268)) ([ef4dd42](https://github.com/Gldywn/gatekeeper/commit/ef4dd4253d9fcf775391d81473fbe22820134baa))
* **app:** add Ask your agent and a first step into permissions ([#191](https://github.com/Gldywn/gatekeeper/issues/191)) ([23e0470](https://github.com/Gldywn/gatekeeper/commit/23e0470dc31341867dbaf17bb7be6b9ca17bffd8))
* **app:** add Gemini Decision and test local model support ([#188](https://github.com/Gldywn/gatekeeper/issues/188)) ([697e896](https://github.com/Gldywn/gatekeeper/commit/697e896a1e9a1066eb9c1fbe3c6f6be366073f11))
* **app:** add Kev-4B, a decision model that runs on the Mac ([#221](https://github.com/Gldywn/gatekeeper/issues/221)) ([078e73e](https://github.com/Gldywn/gatekeeper/commit/078e73e301f9e08f5b19d7a5d25eec2ff156c8cf))
* **app:** add table and column permissions for saved connections ([#183](https://github.com/Gldywn/gatekeeper/issues/183)) ([909895c](https://github.com/Gldywn/gatekeeper/commit/909895c876c4e294c6a35225a90acc2fb49845d7))
* **app:** approve PostgreSQL changes from the Mac app ([#215](https://github.com/Gldywn/gatekeeper/issues/215)) ([283f442](https://github.com/Gldywn/gatekeeper/commit/283f4428bb4046b32d4d97c20f808968cbc05ad6))
* **app:** ask about schema access for each new connection ([#294](https://github.com/Gldywn/gatekeeper/issues/294)) ([debc17e](https://github.com/Gldywn/gatekeeper/commit/debc17ed81402013756c7a5367ec610160dbf5e9))
* **app:** ask Codex and review its queries in the conversation ([#279](https://github.com/Gldywn/gatekeeper/issues/279)) ([6601804](https://github.com/Gldywn/gatekeeper/commit/66018045ce85c65481d7534b1f0ffcad7e09a819))
* **app:** ask for another database from the connection sheet ([#273](https://github.com/Gldywn/gatekeeper/issues/273)) ([3560d91](https://github.com/Gldywn/gatekeeper/commit/3560d91e1904332f70a571fe8d5c14b21213efcc))
* **app:** bind Ask sessions and withhold unshared results ([#276](https://github.com/Gldywn/gatekeeper/issues/276)) ([9f20acd](https://github.com/Gldywn/gatekeeper/commit/9f20acd40a8004fe4b696906abbedc3cb4c2ed5c))
* **app:** build the Kev helper offline from pinned inputs ([#194](https://github.com/Gldywn/gatekeeper/issues/194)) ([8a34a8f](https://github.com/Gldywn/gatekeeper/commit/8a34a8fee991d46f4915e1c1716999f3aa529eac))
* **app:** bundle the service as a single executable ([#195](https://github.com/Gldywn/gatekeeper/issues/195)) ([9ca1ffe](https://github.com/Gldywn/gatekeeper/commit/9ca1ffea1f556ce09db5e2db05c89294190637d1))
* **app:** check changes against the user the database reports ([#269](https://github.com/Gldywn/gatekeeper/issues/269)) ([f6afe78](https://github.com/Gldywn/gatekeeper/commit/f6afe783bdcc8337e91f1ff51fe83a77d3f22e43))
* **app:** check five data risks before approving reads ([#280](https://github.com/Gldywn/gatekeeper/issues/280)) ([7746494](https://github.com/Gldywn/gatekeeper/commit/774649458ea8f71e5001b6743090ca129e8e0496))
* **app:** check PostgreSQL reads with the selected decision model ([#182](https://github.com/Gldywn/gatekeeper/issues/182)) ([9d6b390](https://github.com/Gldywn/gatekeeper/commit/9d6b3904790b369d6a81fbbb3a8af06af3f1e984))
* **app:** complete Ask with Claude, questions, sharing and first tab ([#285](https://github.com/Gldywn/gatekeeper/issues/285)) ([c192f14](https://github.com/Gldywn/gatekeeper/commit/c192f1433b58c35cdd48d3e49e84060b0fbbbef4))
* **app:** connect to Amazon RDS without choosing a CA file ([#264](https://github.com/Gldywn/gatekeeper/issues/264)) ([f4acf29](https://github.com/Gldywn/gatekeeper/commit/f4acf293fbee5d44d2619b9a9dea5ff8476d9874))
* **app:** connect to Supabase without choosing a CA file ([#265](https://github.com/Gldywn/gatekeeper/issues/265)) ([5b05308](https://github.com/Gldywn/gatekeeper/commit/5b053083ea4ac7d7b2c3e159d6d44d365277fe55))
* **app:** enable updates with the release public key ([#208](https://github.com/Gldywn/gatekeeper/issues/208)) ([2ba58ab](https://github.com/Gldywn/gatekeeper/commit/2ba58abdd08f08f02112836977f260987599e887))
* **app:** export the Audit Trail by period or selected days ([#225](https://github.com/Gldywn/gatekeeper/issues/225)) ([161f638](https://github.com/Gldywn/gatekeeper/commit/161f638058a9e95c7e2764c878101833a96723ad))
* **app:** follow permissions through nested reads ([#236](https://github.com/Gldywn/gatekeeper/issues/236)) ([82b3fc2](https://github.com/Gldywn/gatekeeper/commit/82b3fc298f3c5346bd6a1f715f0e6335151d52d1))
* **app:** format Ask replies and keep the first unread line in view ([#295](https://github.com/Gldywn/gatekeeper/issues/295)) ([9a16eec](https://github.com/Gldywn/gatekeeper/commit/9a16eec84d38775f5416e3da2f1f5bcb08c9d801))
* **app:** give the agent tools their final names ([#198](https://github.com/Gldywn/gatekeeper/issues/198)) ([e37c131](https://github.com/Gldywn/gatekeeper/commit/e37c131f6758f88c9c45f93932369c8daf779136))
* **app:** guide cloud model key setup before activation ([#250](https://github.com/Gldywn/gatekeeper/issues/250)) ([20d1df5](https://github.com/Gldywn/gatekeeper/commit/20d1df5603958d7855e190a6fbf3b015319a6ff5))
* **app:** guide first setup and limit long queries by default ([#257](https://github.com/Gldywn/gatekeeper/issues/257)) ([c289334](https://github.com/Gldywn/gatekeeper/commit/c28933434a7c6399d213eeeb308fdbccf2d6efa0))
* **app:** import saved connections from Beekeeper Studio ([#233](https://github.com/Gldywn/gatekeeper/issues/233)) ([56cf135](https://github.com/Gldywn/gatekeeper/commit/56cf13517c38367a14b72c62205c2309fdbf8d37))
* **app:** install a signed local build from the current commit ([#229](https://github.com/Gldywn/gatekeeper/issues/229)) ([6b9bd82](https://github.com/Gldywn/gatekeeper/commit/6b9bd82c6d11956fd072dca89594c294cbe745bd))
* **app:** install pinned local model files and signed helpers ([#192](https://github.com/Gldywn/gatekeeper/issues/192)) ([7bec5ce](https://github.com/Gldywn/gatekeeper/commit/7bec5ce0163b7fb9fc21e724af15bd073953ff5a))
* **app:** keep disconnected work available until Connect ([#308](https://github.com/Gldywn/gatekeeper/issues/308)) ([a1b8184](https://github.com/Gldywn/gatekeeper/commit/a1b81843d1d9a145387d328f34184d393c3dd3c5))
* **app:** keep permission marks and model alerts with each decision ([#266](https://github.com/Gldywn/gatekeeper/issues/266)) ([ca55a53](https://github.com/Gldywn/gatekeeper/commit/ca55a53fae4d91c927822d348f5ff39cfc5f5d02))
* **app:** let a person settle what a column contains ([#312](https://github.com/Gldywn/gatekeeper/issues/312)) ([80684ca](https://github.com/Gldywn/gatekeeper/commit/80684cabb6ad09a42259f14ec9421b24e313ece8))
* **app:** let a person trust their server's certificate authority ([#261](https://github.com/Gldywn/gatekeeper/issues/261)) ([cb313d4](https://github.com/Gldywn/gatekeeper/commit/cb313d406f38fd98f4a3aca51ce2ca30dbdd0f04))
* **app:** let people review feedback drafts before opening GitHub ([#212](https://github.com/Gldywn/gatekeeper/issues/212)) ([91a2afc](https://github.com/Gldywn/gatekeeper/commit/91a2afcf1dd72dafde01b3fa02d74d1299805b7e))
* **app:** make and sign the update files of a release ([#235](https://github.com/Gldywn/gatekeeper/issues/235)) ([868dc97](https://github.com/Gldywn/gatekeeper/commit/868dc97d9021b9a2c6c3dd35dbc36f534f9a04c4))
* **app:** make the review card's findings clear at a glance ([#238](https://github.com/Gldywn/gatekeeper/issues/238)) ([a451694](https://github.com/Gldywn/gatekeeper/commit/a4516949e68a5bd00f4f34dccbdd65c8c6815e22))
* **app:** map a readable schema and toggle its columns ([#307](https://github.com/Gldywn/gatekeeper/issues/307)) ([ec02207](https://github.com/Gldywn/gatekeeper/commit/ec02207db434e689d2c367d373fb584f33055788))
* **app:** notarize the app and ship a signed disk image ([#202](https://github.com/Gldywn/gatekeeper/issues/202)) ([ea227de](https://github.com/Gldywn/gatekeeper/commit/ea227de0fbc545b416e13e39682fe5c9fc0928c2))
* **app:** open result rows in a split view ([#201](https://github.com/Gldywn/gatekeeper/issues/201)) ([16e82f2](https://github.com/Gldywn/gatekeeper/commit/16e82f249456cd0fd7ac13b8c77cfe643d1d8db2))
* **app:** remember the last selected connection ([#309](https://github.com/Gldywn/gatekeeper/issues/309)) ([44b5d04](https://github.com/Gldywn/gatekeeper/commit/44b5d04985f8fe694f48614c0625f08a85dc0971))
* **app:** reorder saved connections in the sidebar ([#299](https://github.com/Gldywn/gatekeeper/issues/299)) ([53e6d62](https://github.com/Gldywn/gatekeeper/commit/53e6d62c1356dd0713f5312e6ddc4c811bfe77a0))
* **app:** restore query controls, error details and alert sounds ([#224](https://github.com/Gldywn/gatekeeper/issues/224)) ([6858d13](https://github.com/Gldywn/gatekeeper/commit/6858d13e8b7641b5542fd6dc6afa069905c684d9))
* **app:** review PostgreSQL reads in the unpublished Mac app ([#178](https://github.com/Gldywn/gatekeeper/issues/178)) ([e1fc268](https://github.com/Gldywn/gatekeeper/commit/e1fc268e4080ba898b4f9746c36d357c56abab00))
* **app:** run Ask conversations through a closed Codex ([#277](https://github.com/Gldywn/gatekeeper/issues/277)) ([2ba93da](https://github.com/Gldywn/gatekeeper/commit/2ba93da3cb16d157cd4ec5e36c088720206ecb63))
* **app:** run setup before connecting in the unpublished Mac app ([#179](https://github.com/Gldywn/gatekeeper/issues/179)) ([c4a7f9e](https://github.com/Gldywn/gatekeeper/commit/c4a7f9e95972fc4a441b6992905538d7ca163588))
* **app:** share connection tags and match exact labels ([#278](https://github.com/Gldywn/gatekeeper/issues/278)) ([5c633a9](https://github.com/Gldywn/gatekeeper/commit/5c633a90d3285d561d9856e10dea10642fdea88f))
* **app:** show connection names and add Remember mode ([#185](https://github.com/Gldywn/gatekeeper/issues/185)) ([cdd1954](https://github.com/Gldywn/gatekeeper/commit/cdd1954a0c130356f2583e195b10b748a7a56627))
* **app:** show connection names in their saved color ([#210](https://github.com/Gldywn/gatekeeper/issues/210)) ([c1bd2be](https://github.com/Gldywn/gatekeeper/commit/c1bd2befcfee9bb9bdc2de0962feee0e32f0a44b))
* **app:** show database logos in connection views ([#196](https://github.com/Gldywn/gatekeeper/issues/196)) ([07641a9](https://github.com/Gldywn/gatekeeper/commit/07641a90a1d99fdffd592f0a819753d73290b663))
* **app:** show what the app is waiting for ([#232](https://github.com/Gldywn/gatekeeper/issues/232)) ([0b79583](https://github.com/Gldywn/gatekeeper/commit/0b795835d482505f7ac9b796a132d644c27f76af))
* **app:** sign and sandbox the Kev helper ([#204](https://github.com/Gldywn/gatekeeper/issues/204)) ([be25c5b](https://github.com/Gldywn/gatekeeper/commit/be25c5ba07e643f9c18f133c00c45c200595abfe))
* **app:** sign the app inside out with hardened runtime ([#200](https://github.com/Gldywn/gatekeeper/issues/200)) ([c4d51cc](https://github.com/Gldywn/gatekeeper/commit/c4d51ccd0496f00452f68c849123acac554695fc))
* **app:** signal changes without moving decision controls ([#256](https://github.com/Gldywn/gatekeeper/issues/256)) ([7501f5e](https://github.com/Gldywn/gatekeeper/commit/7501f5edb42e94bb83b30d76526c5a5cebee9edd))
* **app:** start in require and follow the TLS mode of a pasted URL ([#271](https://github.com/Gldywn/gatekeeper/issues/271)) ([589d714](https://github.com/Gldywn/gatekeeper/commit/589d71471c14cd724ebf520128e50c195561c776))
* **app:** switch databases within a saved connection ([#304](https://github.com/Gldywn/gatekeeper/issues/304)) ([0162c2d](https://github.com/Gldywn/gatekeeper/commit/0162c2d37f70a8b39e5a70a8476a778b65400d03))
* **app:** tell the host and the window instead of asking on a clock ([#260](https://github.com/Gldywn/gatekeeper/issues/260)) ([d18af38](https://github.com/Gldywn/gatekeeper/commit/d18af38c274e7ec4cda135fca68cf0e8df36cf2e))
* **app:** turn off the decision model without deleting its key ([#288](https://github.com/Gldywn/gatekeeper/issues/288)) ([8ec7630](https://github.com/Gldywn/gatekeeper/commit/8ec7630864eba6d396eb1743d2de5c8146e38bd7))
* **app:** unify sheets, confirmations and contextual panels ([#240](https://github.com/Gldywn/gatekeeper/issues/240)) ([cc6bd6a](https://github.com/Gldywn/gatekeeper/commit/cc6bd6aea38a98f2e4224b6ae5bbd1176a27edd4))
* **app:** update the app from this repository's releases ([#206](https://github.com/Gldywn/gatekeeper/issues/206)) ([fc1eb8c](https://github.com/Gldywn/gatekeeper/commit/fc1eb8c342103963d416003fbb8db4b86c353f13))
* **app:** verify a server name from the certificate behind a tunnel ([#267](https://github.com/Gldywn/gatekeeper/issues/267)) ([5f50615](https://github.com/Gldywn/gatekeeper/commit/5f506155c101aa3235991a77e5b4bd2799040a75))
* **app:** verify new connections before offering a TLS retry ([#274](https://github.com/Gldywn/gatekeeper/issues/274)) ([97015c5](https://github.com/Gldywn/gatekeeper/commit/97015c54895abf151aab4b8f986f31e30aa26911))
* **ask:** group query details and mark new replies ([#290](https://github.com/Gldywn/gatekeeper/issues/290)) ([e14108f](https://github.com/Gldywn/gatekeeper/commit/e14108ffb714a96ecad02d78070d8cede1eb6390))
* classify proposals and prepare bound PostgreSQL changes ([#213](https://github.com/Gldywn/gatekeeper/issues/213)) ([1d48d6a](https://github.com/Gldywn/gatekeeper/commit/1d48d6a484789f911a1158c56e9736941718a066))
* **landing:** introduce the desktop app on the site, README and guides. ([#220](https://github.com/Gldywn/gatekeeper/issues/220)) ([3d3de2d](https://github.com/Gldywn/gatekeeper/commit/3d3de2dd3c07fe71d4c2eaad6118cbc1e703969b))
* **schema:** include enum labels on readable columns ([#259](https://github.com/Gldywn/gatekeeper/issues/259)) ([1b3ef56](https://github.com/Gldywn/gatekeeper/commit/1b3ef569494470540f8bc5ae2c3b3a20d7bbf8db))
* **schema:** include the values a CHECK lists on readable columns ([#275](https://github.com/Gldywn/gatekeeper/issues/275)) ([cbb48a5](https://github.com/Gldywn/gatekeeper/commit/cbb48a5d349df29838434bf1063a19503ba6e13f))


### Bug Fixes

* **app:** accept a command behavior picked in its menu ([#245](https://github.com/Gldywn/gatekeeper/issues/245)) ([e5dbf79](https://github.com/Gldywn/gatekeeper/commit/e5dbf79da101b6e7f9abf0471bae657867c4775e))
* **app:** act on a click only where its press began ([#253](https://github.com/Gldywn/gatekeeper/issues/253)) ([24b91d4](https://github.com/Gldywn/gatekeeper/commit/24b91d436690a633186a76b450aa0220fd3a014b))
* **app:** align empty lists and separate locks from initials ([#297](https://github.com/Gldywn/gatekeeper/issues/297)) ([6e94b1c](https://github.com/Gldywn/gatekeeper/commit/6e94b1c6db146a40b4e71b92e88abb246a8eca8b))
* **app:** align queue and clarify empty agent and table states ([#306](https://github.com/Gldywn/gatekeeper/issues/306)) ([7ec0c88](https://github.com/Gldywn/gatekeeper/commit/7ec0c888c9accd7ea52b04de3e5e19464550929b))
* **app:** center connection initials and framed icons ([#289](https://github.com/Gldywn/gatekeeper/issues/289)) ([a980bd5](https://github.com/Gldywn/gatekeeper/commit/a980bd5f1972a0a54a6fe54bbef0f3e372a157cb))
* **app:** clarify empty panels and keep query results visible ([#293](https://github.com/Gldywn/gatekeeper/issues/293)) ([79ed79b](https://github.com/Gldywn/gatekeeper/commit/79ed79be66b00326051ca9ab37e33e4aba360eec))
* **app:** clear Show output once an opening ends ([#284](https://github.com/Gldywn/gatekeeper/issues/284)) ([5182942](https://github.com/Gldywn/gatekeeper/commit/5182942b17698c7c59bca1ce1c223c9b461e72a2))
* **app:** draw every sheet as designed in the app's own engine ([#239](https://github.com/Gldywn/gatekeeper/issues/239)) ([01cdc5f](https://github.com/Gldywn/gatekeeper/commit/01cdc5fdef0ee4a6dbcdb0068bdbdf213665fdd0))
* **app:** edit a long setup command from end to end ([#286](https://github.com/Gldywn/gatekeeper/issues/286)) ([ac792aa](https://github.com/Gldywn/gatekeeper/commit/ac792aab428bd5ccca93dcf88ef00e4327fb14d8))
* **app:** explain connection failures beside the relevant fields ([#228](https://github.com/Gldywn/gatekeeper/issues/228)) ([dcfdcaf](https://github.com/Gldywn/gatekeeper/commit/dcfdcaf072901f845cb72df251140114a014c370))
* **app:** follow modal layers in the native proof and align controls ([#241](https://github.com/Gldywn/gatekeeper/issues/241)) ([38544d5](https://github.com/Gldywn/gatekeeper/commit/38544d510a5affde9f44143020d475a9e2bfd014))
* **app:** group Ask agents and reuse the Claude Code mascot ([#292](https://github.com/Gldywn/gatekeeper/issues/292)) ([1875e67](https://github.com/Gldywn/gatekeeper/commit/1875e67a169ac18dfd58bb88c2b24ff244181fe3))
* **app:** hold Approve on a read that arrives by itself ([#254](https://github.com/Gldywn/gatekeeper/issues/254)) ([4d26cea](https://github.com/Gldywn/gatekeeper/commit/4d26cead4c8ae868e79bd04bf7a2b2cd39607d2c))
* **app:** hold Auto mode reads of data stored elsewhere ([#252](https://github.com/Gldywn/gatekeeper/issues/252)) ([04d2a83](https://github.com/Gldywn/gatekeeper/commit/04d2a831e96c281f5909672f2c694614951eb50d))
* **app:** hold Auto mode reads of opaque built-ins and views ([#189](https://github.com/Gldywn/gatekeeper/issues/189)) ([c5c4ba8](https://github.com/Gldywn/gatekeeper/commit/c5c4ba8604a51d85ee179228301d8cc9b74549cf))
* **app:** hold volatile and set-returning calls in Auto mode ([#234](https://github.com/Gldywn/gatekeeper/issues/234)) ([d154465](https://github.com/Gldywn/gatekeeper/commit/d154465a1694af6835dacbcdb9c589b8046a74e6))
* **app:** identify requests by session name ([#249](https://github.com/Gldywn/gatekeeper/issues/249)) ([286bc68](https://github.com/Gldywn/gatekeeper/commit/286bc68fcb7b15546077238d8982d232efaba829))
* **app:** isolate service descriptors and retire owned sockets ([#190](https://github.com/Gldywn/gatekeeper/issues/190)) ([54c45d9](https://github.com/Gldywn/gatekeeper/commit/54c45d95f29310c3b24480a88817f77d284a966d))
* **app:** keep Approve and the conversation in place in Ask ([#287](https://github.com/Gldywn/gatekeeper/issues/287)) ([c69447c](https://github.com/Gldywn/gatekeeper/commit/c69447cd8c78a005ac3ca5f0b30893b65455fb7e))
* **app:** keep focus rings for keyboard navigation ([#298](https://github.com/Gldywn/gatekeeper/issues/298)) ([2a23511](https://github.com/Gldywn/gatekeeper/commit/2a23511496c49e4287d4b4151d2022b11e533e3a))
* **app:** keep macOS agent access alerts legible across focus changes ([#296](https://github.com/Gldywn/gatekeeper/issues/296)) ([e9ac2dc](https://github.com/Gldywn/gatekeeper/commit/e9ac2dc4c4bb7f22c912bf3b4cd612fafcaa8ef7))
* **app:** keep SQL from showing through Queue actions ([#310](https://github.com/Gldywn/gatekeeper/issues/310)) ([97caefa](https://github.com/Gldywn/gatekeeper/commit/97caefaa57eaa0421966cde6fdebe78db94b3e30))
* **app:** keep the caret in the selected command field ([#300](https://github.com/Gldywn/gatekeeper/issues/300)) ([4f81b05](https://github.com/Gldywn/gatekeeper/commit/4f81b05d52afebd2230acefd0163c0b4d9e1cd92))
* **app:** open row details on click and keep window buttons clear ([#301](https://github.com/Gldywn/gatekeeper/issues/301)) ([cf6400a](https://github.com/Gldywn/gatekeeper/commit/cf6400ad6d2974564d39860b07495f4235cd5285))
* **app:** prevent prepared transactions in unpublished Mac reads ([#180](https://github.com/Gldywn/gatekeeper/issues/180)) ([49622f5](https://github.com/Gldywn/gatekeeper/commit/49622f5c1201e460d295bf42a8a5cd7e34bc8209))
* **app:** remove connection name popups and prevent gear clipping ([#291](https://github.com/Gldywn/gatekeeper/issues/291)) ([90fcb81](https://github.com/Gldywn/gatekeeper/commit/90fcb817fc986ff3dd1beb9f787f466725d0e51c))
* **app:** restore navigation and keep permissions and sessions clear ([#247](https://github.com/Gldywn/gatekeeper/issues/247)) ([8aa2a21](https://github.com/Gldywn/gatekeeper/commit/8aa2a217cb7cb37b518dbdebaf46ee5e77046487))
* **app:** restore SQL corner marks in Queue and Audit Trail ([#219](https://github.com/Gldywn/gatekeeper/issues/219)) ([3bb24cc](https://github.com/Gldywn/gatekeeper/commit/3bb24cc35a0b8d57d1780b2b634aff9532bdfa13))
* **app:** shorten TMPDIR for Before connecting commands ([#263](https://github.com/Gldywn/gatekeeper/issues/263)) ([457ec07](https://github.com/Gldywn/gatekeeper/commit/457ec07cde8da59a481c888978516944900b0a95))
* **app:** show connection errors beside the rejected field ([#246](https://github.com/Gldywn/gatekeeper/issues/246)) ([15c28cb](https://github.com/Gldywn/gatekeeper/commit/15c28cbfff622a0fcc6d0998249d94c507cf7898))
* **app:** show only Settings after an agent registers ([#302](https://github.com/Gldywn/gatekeeper/issues/302)) ([355b4d7](https://github.com/Gldywn/gatekeeper/commit/355b4d7b9bbfeebfa19940e73dd7e48f91f19264))
* **app:** show only the flagged columns in Adjust ([#311](https://github.com/Gldywn/gatekeeper/issues/311)) ([e4a69e7](https://github.com/Gldywn/gatekeeper/commit/e4a69e701f2b73394de1839cef419d24160a2192))
* **app:** stop holding Auto mode reads over harmless added types ([#258](https://github.com/Gldywn/gatekeeper/issues/258)) ([cdca50b](https://github.com/Gldywn/gatekeeper/commit/cdca50b11ed3f2b84ab4dd32d9673ed3cdddffda))
* **app:** stop holding BETWEEN and other ordinary forms in Auto mode ([#244](https://github.com/Gldywn/gatekeeper/issues/244)) ([88313dd](https://github.com/Gldywn/gatekeeper/commit/88313dd5f81bee73e3a420bcbac36da668d81a6b))
* **app:** stop moving connections and tabs with no button held ([#305](https://github.com/Gldywn/gatekeeper/issues/305)) ([ccb8c45](https://github.com/Gldywn/gatekeeper/commit/ccb8c45d3cc6c8571fbc7a28709cf7f16e78c1e1))
* **app:** test a TypeSafe key with a real decision ([#243](https://github.com/Gldywn/gatekeeper/issues/243)) ([89011db](https://github.com/Gldywn/gatekeeper/commit/89011db3a7ebd3e901450360605db446236385d9))
* **app:** wait for the relay reference and time the permission test ([#187](https://github.com/Gldywn/gatekeeper/issues/187)) ([fa0e220](https://github.com/Gldywn/gatekeeper/commit/fa0e2203c5296421527d015773e99898e45aba6f))
* **plugin:** fill the available width with the approval panel ([#176](https://github.com/Gldywn/gatekeeper/issues/176)) ([ca42e92](https://github.com/Gldywn/gatekeeper/commit/ca42e9238169e11d907e6b720d133a043040de50))
* **service:** require approval above 52,000 masked SQL characters ([#226](https://github.com/Gldywn/gatekeeper/issues/226)) ([4203b0e](https://github.com/Gldywn/gatekeeper/commit/4203b0ee2a2d5fbce768cd38b7569f0b23222b06))
* **service:** require review for encoded, long or hidden names ([#222](https://github.com/Gldywn/gatekeeper/issues/222)) ([5a40c16](https://github.com/Gldywn/gatekeeper/commit/5a40c163d65411a5d3363201209e07b1db782468))
* **service:** separate rejection notes and report insert requirements ([#230](https://github.com/Gldywn/gatekeeper/issues/230)) ([4a39f53](https://github.com/Gldywn/gatekeeper/commit/4a39f531821d6d4514b474c518e920c17453b65d))
* show Gatekeeper Mini as coming soon ([#231](https://github.com/Gldywn/gatekeeper/issues/231)) ([d7b6273](https://github.com/Gldywn/gatekeeper/commit/d7b627338a86fff18d42c5538005a88ddb74fd8d))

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
