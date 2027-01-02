# Changelog

## [0.13.1](https://github.com/jimmy-guzman/notras/compare/v0.13.0...v0.13.1) (2027-01-02)


### Features

* **editor:** ✨ widen notes & enlarge their text ([#694](https://github.com/jimmy-guzman/notras/issues/694)) ([42b621f](https://github.com/jimmy-guzman/notras/commit/42b621f4b37caaf06ac225c277b93f51d98c05c4))
* **icon:** ✨ draw a two-line icon, as liquid glass on macos ([#685](https://github.com/jimmy-guzman/notras/issues/685)) ([e8acc5c](https://github.com/jimmy-guzman/notras/commit/e8acc5cbdc72de81b1fdb607f4cc533974ca7b30))


### Bug Fixes

* **editor:** 🐛 keep the text around a new heading as text ([#690](https://github.com/jimmy-guzman/notras/issues/690)) ([f10cfe4](https://github.com/jimmy-guzman/notras/commit/f10cfe4a9342c44d9ba11a5aa66aaf9e90c45637))
* **notes:** 🐛 put a note first when you search its path ([#695](https://github.com/jimmy-guzman/notras/issues/695)) ([a10e4c6](https://github.com/jimmy-guzman/notras/commit/a10e4c6a06b694b93fa146efa41a9d5c54dc9905))
* **notes:** 🐛 show outside changes right away ([#691](https://github.com/jimmy-guzman/notras/issues/691)) ([47b6a9d](https://github.com/jimmy-guzman/notras/commit/47b6a9d11d9307b673187c7101927382c0b403ca))

## [0.13.0](https://github.com/jimmy-guzman/notras/compare/v0.12.13...v0.13.0) (2026-12-31)


### ⚠ BREAKING CHANGES

* **cli:** 💥 the app's program is now notras-app. If notras opens at login, turn that off and on again in settings. On Linux, updating a .deb or .rpm install closes the app once without reopening it, so open it again from its icon
* **ui:** 💥 graph view and ⌘⌥G are gone, and links to notes that do not exist no longer show in the app

### Features

* **cli:** ✨ open a note from the terminal & file manager ([#682](https://github.com/jimmy-guzman/notras/issues/682)) ([98a7641](https://github.com/jimmy-guzman/notras/commit/98a7641de47c9cce319088c8fc398ec7f2176b19))
* **cli:** ✨ search your notes from the terminal ([534c230](https://github.com/jimmy-guzman/notras/commit/534c230630775913452655bd2201c792c58ddce1))
* **tabs:** ✨ group the tab list by folder ([#664](https://github.com/jimmy-guzman/notras/issues/664)) ([0151f70](https://github.com/jimmy-guzman/notras/commit/0151f70d1780aeb6e2be3d472f1283fa73b64045))
* **ui:** ✨ drop graph view ([8bd9963](https://github.com/jimmy-guzman/notras/commit/8bd99639d5edbfc6849866722f4a538a9013376d))
* **ui:** ✨ open linked notes at the line ([#653](https://github.com/jimmy-guzman/notras/issues/653)) ([189cdd6](https://github.com/jimmy-guzman/notras/commit/189cdd61206fe4741c2582219516e9d3c89a1094))


### Bug Fixes

* **core:** 🐛 copy & reveal paths windows can open ([#664](https://github.com/jimmy-guzman/notras/issues/664)) ([0151f70](https://github.com/jimmy-guzman/notras/commit/0151f70d1780aeb6e2be3d472f1283fa73b64045))
* **editor:** 🐛 keep blank lines typed with shift+enter ([#648](https://github.com/jimmy-guzman/notras/issues/648)) ([cd3c71d](https://github.com/jimmy-guzman/notras/commit/cd3c71d4e37b521df19b744202310f553fbb9914))
* **editor:** 🐛 keep headings, lists, marks & cells on reopen ([#666](https://github.com/jimmy-guzman/notras/issues/666)) ([a7bd42e](https://github.com/jimmy-guzman/notras/commit/a7bd42e82a87cec77d2c188b49796873118c6037))
* **editor:** 🐛 keep indented code fences & bump deps ([#643](https://github.com/jimmy-guzman/notras/issues/643)) ([94e0cff](https://github.com/jimmy-guzman/notras/commit/94e0cff8ffe6eb794c08a3249dae856bd85152bb))
* **editor:** 🐛 keep inline code, list numbers & headings on save ([#663](https://github.com/jimmy-guzman/notras/issues/663)) ([42d3788](https://github.com/jimmy-guzman/notras/commit/42d378868e83f4df2b31ee23286f9d28483036c5))
* **editor:** 🐛 keep the lines of inline code on save ([#677](https://github.com/jimmy-guzman/notras/issues/677)) ([b2fb40a](https://github.com/jimmy-guzman/notras/commit/b2fb40a33790bf6da4b259f4464224ae411428b3))
* **editor:** 🐛 leave a note unsaved when it is only opened ([#680](https://github.com/jimmy-guzman/notras/issues/680)) ([f11b248](https://github.com/jimmy-guzman/notras/commit/f11b24871e2eb08b7228b99a5244baa6d67809e9))
* **editor:** 🐛 read notes alike in the editor ([#669](https://github.com/jimmy-guzman/notras/issues/669)) ([622c47d](https://github.com/jimmy-guzman/notras/commit/622c47d2bcbd55229caee472f9fabfef37547d01))
* **editor:** 🐛 run one action on ⌘E and ⌘⌥1 to ⌘⌥4 in a note ([#649](https://github.com/jimmy-guzman/notras/issues/649)) ([3c57c4f](https://github.com/jimmy-guzman/notras/commit/3c57c4fd722fc88bade7545ec28368b62978a0d5))
* **notes:** 🐛 count a note's filename or path as a mention ([#683](https://github.com/jimmy-guzman/notras/issues/683)) ([ecae23b](https://github.com/jimmy-guzman/notras/commit/ecae23ba9e96f480b48f201a01d450be87ea57d1))
* **notes:** 🐛 end a code span title at the first line ([#671](https://github.com/jimmy-guzman/notras/issues/671)) ([c62e2d7](https://github.com/jimmy-guzman/notras/commit/c62e2d77bfc61e9dd8cfac8045bc578249f5296b))
* **ui:** 🐛 make loading, empty & failure states match ([#681](https://github.com/jimmy-guzman/notras/issues/681)) ([40ee3e0](https://github.com/jimmy-guzman/notras/commit/40ee3e0bda1b3b3f08ca010fb7d3e06fc35b4cbc))
* **ui:** 🐛 make toasts take up less room ([#673](https://github.com/jimmy-guzman/notras/issues/673)) ([a70c57a](https://github.com/jimmy-guzman/notras/commit/a70c57a0eb67ba7621a9fae99afbe806fa6c8d8a))
* **ui:** 🐛 stop offering to create a note from search syntax ([#678](https://github.com/jimmy-guzman/notras/issues/678)) ([aba7c76](https://github.com/jimmy-guzman/notras/commit/aba7c769c5ef021449e6e22b92a7d46cc0075f56))
* **ui:** 🐛 thin the focus outline ([#672](https://github.com/jimmy-guzman/notras/issues/672)) ([94abc53](https://github.com/jimmy-guzman/notras/commit/94abc53922331f7404d645ae1c4e584d8d430b05))


### Refactoring

* **notes:** 🔄 give library paths one owner ([#679](https://github.com/jimmy-guzman/notras/issues/679)) ([a01d045](https://github.com/jimmy-guzman/notras/commit/a01d0453269da5b871c5aff840bdde10ee888888))

## [0.12.13](https://github.com/jimmy-guzman/notras/compare/v0.12.12...v0.12.13) (2026-12-14)


### Features

* **ui:** ✨ choose from seven more themes ([#633](https://github.com/jimmy-guzman/notras/issues/633)) ([df1cbd2](https://github.com/jimmy-guzman/notras/commit/df1cbd26e32e96a150a51457a2f1ca46902e10eb))
* **ui:** ✨ choose nord, everforest, solarized or flexoki ([#634](https://github.com/jimmy-guzman/notras/issues/634)) ([91aca7c](https://github.com/jimmy-guzman/notras/commit/91aca7c3c9c3531ffdbe6cca6f9c434c464f852b))
* **ui:** ✨ open settings in a window & remap shortcuts ([#608](https://github.com/jimmy-guzman/notras/issues/608)) ([02d96f7](https://github.com/jimmy-guzman/notras/commit/02d96f7880f84a571da32880a5def984f803b54c))


### Bug Fixes

* **deps:** 🐛 patch cookie and url advisories ([#609](https://github.com/jimmy-guzman/notras/issues/609)) ([bd5022d](https://github.com/jimmy-guzman/notras/commit/bd5022dbd4c79555ebb62cf7f4b0b67b0d3419fa))
* **notes:** 🐛 index bare links as the editor draws them ([#628](https://github.com/jimmy-guzman/notras/issues/628)) ([2d70dad](https://github.com/jimmy-guzman/notras/commit/2d70dad3152b29f02e43352bf094d890224ac925))

## [0.12.12](https://github.com/jimmy-guzman/notras/compare/v0.12.11...v0.12.12) (2026-12-02)


### Features

* **notes:** ✨ search notes from anywhere ([#603](https://github.com/jimmy-guzman/notras/issues/603)) ([4a122d3](https://github.com/jimmy-guzman/notras/commit/4a122d320e6fcb9cbe805c3a0c276f38c12ed035))


### Bug Fixes

* **ui:** 🐛 keep a refresh error up until it recovers ([#606](https://github.com/jimmy-guzman/notras/issues/606)) ([8190c43](https://github.com/jimmy-guzman/notras/commit/8190c430c313940c3e95b4f72256a54c6e6c9964))
* **ui:** 🐛 retry a failed save and show shortcuts like macOS ([#605](https://github.com/jimmy-guzman/notras/issues/605)) ([c8ec0d4](https://github.com/jimmy-guzman/notras/commit/c8ec0d4a7f444b4fe3b2adf141afcf6c04f5bb36))

## [0.12.11](https://github.com/jimmy-guzman/notras/compare/v0.12.10...v0.12.11) (2026-11-30)


### Features

* **editor:** ✨ color code the moment it is typed ([#533](https://github.com/jimmy-guzman/notras/issues/533)) ([a4e6682](https://github.com/jimmy-guzman/notras/commit/a4e6682cca67c2dbd5dc159da22f1c8885d82b62))


### Bug Fixes

* **ui:** 🐛 move the sidebar button to the edge in fullscreen ([#593](https://github.com/jimmy-guzman/notras/issues/593)) ([3308c32](https://github.com/jimmy-guzman/notras/commit/3308c322b7e304a3635bda5547501a9394383e48))
* **ui:** 🐛 open huge note groups without a stall ([#598](https://github.com/jimmy-guzman/notras/issues/598)) ([b6bca0b](https://github.com/jimmy-guzman/notras/commit/b6bca0b7e533e54d263f4f602a3acf01543be06e))
* **ui:** 🐛 simplify jot and preserve pending edits ([#602](https://github.com/jimmy-guzman/notras/issues/602)) ([66475ef](https://github.com/jimmy-guzman/notras/commit/66475ef0e05e3de734805fffd1e9ffee8cabbf16))

## [0.12.10](https://github.com/jimmy-guzman/notras/compare/v0.12.9...v0.12.10) (2026-11-24)


### Features

* **notes:** ✨ browse history by day with ⌘⌥3 ([#590](https://github.com/jimmy-guzman/notras/issues/590)) ([d975bae](https://github.com/jimmy-guzman/notras/commit/d975baedf3976495cc4df71676674aeb1d6bb41a))

## [0.12.9](https://github.com/jimmy-guzman/notras/compare/v0.12.8...v0.12.9) (2026-11-23)


### Features

* **editor:** ✨ read aliases, headings & sizes in wikilinks ([#571](https://github.com/jimmy-guzman/notras/issues/571)) ([202d132](https://github.com/jimmy-guzman/notras/commit/202d132ad9fa7b27431a976bb11656d27423e42d))
* **ui:** ✨ choose a theme, inki or catppuccin ([#569](https://github.com/jimmy-guzman/notras/issues/569)) ([97957ad](https://github.com/jimmy-guzman/notras/commit/97957adc0af71b6c42102d0b4c97fc0217d28eed))
* **ui:** ✨ flatten the interface around the note ([#586](https://github.com/jimmy-guzman/notras/issues/586)) ([2bf8e88](https://github.com/jimmy-guzman/notras/commit/2bf8e88461fde244f51aa98d345d5a621a28af51))


### Bug Fixes

* **ui:** 🐛 resize side panels independently ([#585](https://github.com/jimmy-guzman/notras/issues/585)) ([e74938e](https://github.com/jimmy-guzman/notras/commit/e74938e768947ad2aac39949ab3cfaa295cadf55))
* **ui:** 🐛 use the ellipsis character in interface copy ([#587](https://github.com/jimmy-guzman/notras/issues/587)) ([28db8ce](https://github.com/jimmy-guzman/notras/commit/28db8ce99511b19fbe7a563da0bf175e59adb170))

## [0.12.8](https://github.com/jimmy-guzman/notras/compare/v0.12.7...v0.12.8) (2026-11-16)


### Features

* **notes:** ✨ see links to and from a note with ⌘⇧L ([#565](https://github.com/jimmy-guzman/notras/issues/565)) ([a7ca031](https://github.com/jimmy-guzman/notras/commit/a7ca031361863e93aa7dc00518fad17beb82196f))


### Bug Fixes

* **editor:** 🐛 keep empty list items & table cells as written ([#558](https://github.com/jimmy-guzman/notras/issues/558)) ([76a70c2](https://github.com/jimmy-guzman/notras/commit/76a70c275bd4d519dbb72bb655c068e2826c6b32))
* **editor:** 🐛 keep escaped headings, lists & dividers as text ([#547](https://github.com/jimmy-guzman/notras/issues/547)) ([bcc5195](https://github.com/jimmy-guzman/notras/commit/bcc519588adf2023c225edf467c59dbd2a728da2))
* **editor:** 🐛 keep inline html when bolded or made a code block ([#555](https://github.com/jimmy-guzman/notras/issues/555)) ([f0329af](https://github.com/jimmy-guzman/notras/commit/f0329af54b79458d98bbc1214ca896a3ae51d099))
* **editor:** 🐛 keep runs of blank lines without adding &nbsp; ([#561](https://github.com/jimmy-guzman/notras/issues/561)) ([2f84401](https://github.com/jimmy-guzman/notras/commit/2f8440123725560c5addec35f782d2be05fb95dc))
* **notes:** 🐛 read old mac notes line by line ([#542](https://github.com/jimmy-guzman/notras/issues/542)) ([394fd13](https://github.com/jimmy-guzman/notras/commit/394fd131714a9828b1066d621b09e475eaa5baf5))
* **notes:** 🐛 search notes by folder & file name ([#545](https://github.com/jimmy-guzman/notras/issues/545)) ([7d80e70](https://github.com/jimmy-guzman/notras/commit/7d80e704c1fec26d01a37d174ca6482c0e15843f))
* **ui:** 🐛 draw one solid focus outline ([#559](https://github.com/jimmy-guzman/notras/issues/559)) ([dbd27a5](https://github.com/jimmy-guzman/notras/commit/dbd27a5d9f3ffb9249cc51e7eaba1bf408ebc04e))
* **ui:** 🐛 ignore the enter that confirms an ime candidate ([#554](https://github.com/jimmy-guzman/notras/issues/554)) ([d0ff87d](https://github.com/jimmy-guzman/notras/commit/d0ff87d2bd63ad7439fdffefb2b8bc5acfbb7214))


### Refactoring

* 🔄 enforce ./ for siblings, @/ for parents ([#539](https://github.com/jimmy-guzman/notras/issues/539)) ([11443f6](https://github.com/jimmy-guzman/notras/commit/11443f6fc8e1b17cef06fd5a1c7675df3f24bf46))
* **editor:** 🔄 order pastes & syntax answers with p-limit ([#556](https://github.com/jimmy-guzman/notras/issues/556)) ([6cb92a8](https://github.com/jimmy-guzman/notras/commit/6cb92a8405842585f3a089487eb03c61b1a861d9))
* **ui:** 🔄 move the inki palette into its own theme file ([#567](https://github.com/jimmy-guzman/notras/issues/567)) ([fe20aa4](https://github.com/jimmy-guzman/notras/commit/fe20aa4d35af84b9cb1af9bc4092690b0d2c2750))

## [0.12.7](https://github.com/jimmy-guzman/notras/compare/v0.12.6...v0.12.7) (2026-11-12)


### Features

* **editor:** ✨ show github callouts as labelled quotes ([#538](https://github.com/jimmy-guzman/notras/issues/538)) ([ace0cdd](https://github.com/jimmy-guzman/notras/commit/ace0cdd2ad77b68df57a5e80a928a5a37810b541))


### Bug Fixes

* **editor:** 🐛 color added & removed diff lines ([#529](https://github.com/jimmy-guzman/notras/issues/529)) ([9d3e5a5](https://github.com/jimmy-guzman/notras/commit/9d3e5a5c16a6587dc90d640500e8fa89e4fada86))
* **editor:** 🐛 keep &nbsp; blank lines as the file wrote them ([#526](https://github.com/jimmy-guzman/notras/issues/526)) ([7e999ff](https://github.com/jimmy-guzman/notras/commit/7e999ffaf81434150e0827e9870c2a6a32ed13e4))

## [0.12.6](https://github.com/jimmy-guzman/notras/compare/v0.12.5...v0.12.6) (2026-11-11)


### Features

* **editor:** ✨ show an image again once its file changes ([#522](https://github.com/jimmy-guzman/notras/issues/522)) ([0dfb874](https://github.com/jimmy-guzman/notras/commit/0dfb874feedc57b67f9e95f5de905066afefc1eb))


### Bug Fixes

* **editor:** 🐛 keep the caret & underline in setext headings ([#521](https://github.com/jimmy-guzman/notras/issues/521)) ([a66d535](https://github.com/jimmy-guzman/notras/commit/a66d53557c7c8773a27c0459ece20562c93c4ca2))
* **ui:** 🐛 keep tabs still when switching to csv & code ([#519](https://github.com/jimmy-guzman/notras/issues/519)) ([7ad2ef5](https://github.com/jimmy-guzman/notras/commit/7ad2ef518d2680c0efd22a834d0422b9468952b8))
* **ui:** 🐛 stop find opening on title search hits ([#523](https://github.com/jimmy-guzman/notras/issues/523)) ([cbfd87f](https://github.com/jimmy-guzman/notras/commit/cbfd87f61d7a66677b566c948e8f6d93f6ea79d5))


### Refactoring

* **notes:** 🔄 point the frontmatter header at the rust parser ([#518](https://github.com/jimmy-guzman/notras/issues/518)) ([a94bbc8](https://github.com/jimmy-guzman/notras/commit/a94bbc8f809cd5507bfcbaedc09d4c84ef905191))

## [0.12.5](https://github.com/jimmy-guzman/notras/compare/v0.12.4...v0.12.5) (2026-11-10)


### Features

* **ui:** ✨ open code & text files as highlighted tabs ([#516](https://github.com/jimmy-guzman/notras/issues/516)) ([7a22526](https://github.com/jimmy-guzman/notras/commit/7a2252612cd7d7fad025d3147358ffe93c6f5d6f))

## [0.12.4](https://github.com/jimmy-guzman/notras/compare/v0.12.3...v0.12.4) (2026-11-09)


### Features

* **ui:** ✨ open csv & tsv files as tables ([#512](https://github.com/jimmy-guzman/notras/issues/512)) ([d6220e8](https://github.com/jimmy-guzman/notras/commit/d6220e8b6f2388918088807b68f28ebe4123c838))


### Bug Fixes

* **editor:** 🐛 close the gap above shown embeds ([#510](https://github.com/jimmy-guzman/notras/issues/510)) ([5ff0220](https://github.com/jimmy-guzman/notras/commit/5ff022051ef49b4de74f729317087f44e1483493))
* **editor:** 🐛 keep embeds unmarked ([#515](https://github.com/jimmy-guzman/notras/issues/515)) ([52a3638](https://github.com/jimmy-guzman/notras/commit/52a363899d8acfc7c3f70905d9f1360bbc0add0e))
* **editor:** 🐛 link pasted www addresses over https ([#509](https://github.com/jimmy-guzman/notras/issues/509)) ([2826dfd](https://github.com/jimmy-guzman/notras/commit/2826dfde9222ea764d314debbb21c6a6f07bab12))
* **ui:** 🐛 save edits & jots when macOS quits the app ([#505](https://github.com/jimmy-guzman/notras/issues/505)) ([996c09b](https://github.com/jimmy-guzman/notras/commit/996c09be12f6469085aca451b32c90b51abd5cde))

## [0.12.3](https://github.com/jimmy-guzman/notras/compare/v0.12.2...v0.12.3) (2026-11-06)


### Features

* **editor:** ✨ show an image where ![[photo.png]] sits ([#492](https://github.com/jimmy-guzman/notras/issues/492)) ([16d7466](https://github.com/jimmy-guzman/notras/commit/16d7466abcf74420cf594b63081b6c30b12b04f8))
* **ui:** ✨ continue a jot in notras with ⌘O ([#485](https://github.com/jimmy-guzman/notras/issues/485)) ([6445ae0](https://github.com/jimmy-guzman/notras/commit/6445ae0d0cacd461383456e49e67e993456f1bdc))


### Bug Fixes

* **editor:** 🐛 keep the caret in tables in a list ([#496](https://github.com/jimmy-guzman/notras/issues/496)) ([5828d36](https://github.com/jimmy-guzman/notras/commit/5828d368f5571e403572c9ad6cd3e040b71a72cc))
* **notes:** 🐛 index folders named like a note ([#495](https://github.com/jimmy-guzman/notras/issues/495)) ([ebf45de](https://github.com/jimmy-guzman/notras/commit/ebf45def79df33966592842273b57b74ec943860))
* **notes:** 🐛 stop a crash on a link around a wikilink ([#504](https://github.com/jimmy-guzman/notras/issues/504)) ([9ef882e](https://github.com/jimmy-guzman/notras/commit/9ef882ec1512e3739919d4a49b8a1ba9cc555aaa))
* **ui:** 🐛 recover the jot window after a failure ([#494](https://github.com/jimmy-guzman/notras/issues/494)) ([e7a3d0d](https://github.com/jimmy-guzman/notras/commit/e7a3d0d01f49d480358e33a8743cfde51f47adcb))

## [0.12.2](https://github.com/jimmy-guzman/notras/compare/v0.12.1...v0.12.2) (2026-11-04)


### Features

* **ui:** ✨ discard jots & save them on close ([#480](https://github.com/jimmy-guzman/notras/issues/480)) ([da55106](https://github.com/jimmy-guzman/notras/commit/da55106a606d767c4615af14d04854ae979d7cca))


### Bug Fixes

* **notes:** 🐛 keep emoji whole in mention rows ([#482](https://github.com/jimmy-guzman/notras/issues/482)) ([eef808a](https://github.com/jimmy-guzman/notras/commit/eef808a8f86cf931735d908b6e9bbcc0371adcf5))

## [0.12.1](https://github.com/jimmy-guzman/notras/compare/v0.12.0...v0.12.1) (2026-11-02)


### Features

* **ui:** ✨ switch note, source & graph from the panel ([#471](https://github.com/jimmy-guzman/notras/issues/471)) ([55109c3](https://github.com/jimmy-guzman/notras/commit/55109c3eb4b35ffba52b7341caadd120031eb153))


### Bug Fixes

* 🐛 preserve settings after failed writes ([#453](https://github.com/jimmy-guzman/notras/issues/453)) ([28235dd](https://github.com/jimmy-guzman/notras/commit/28235dd222428aeaf07dac3609c0f96d4d44125b))
* **notes:** 🐛 drop link & markup syntax from mentions ([#478](https://github.com/jimmy-guzman/notras/issues/478)) ([91e9dd1](https://github.com/jimmy-guzman/notras/commit/91e9dd1281a30c31e187f2bd85ca9acc403a7ee8))
* **notes:** 🐛 drop link brackets from mentions ([#475](https://github.com/jimmy-guzman/notras/issues/475)) ([6970407](https://github.com/jimmy-guzman/notras/commit/697040721f05134e7c51ed55ac70c7cf75c3d882))
* **notes:** 🐛 keep one index per schema version ([#479](https://github.com/jimmy-guzman/notras/issues/479)) ([23aac67](https://github.com/jimmy-guzman/notras/commit/23aac67b0b60c2880fee6570dc80a9af4f695014))
* **tabs:** 🐛 show note titles on unvisited tabs ([#477](https://github.com/jimmy-guzman/notras/issues/477)) ([b6fec23](https://github.com/jimmy-guzman/notras/commit/b6fec23a4cfc1280b911502f3e97656593f0d0bf))
* **ui:** 🐛 lighter icons & tabs aligned to the title bar ([#469](https://github.com/jimmy-guzman/notras/issues/469)) ([bafdd07](https://github.com/jimmy-guzman/notras/commit/bafdd0731c39d3dca9ffa763129c0a44e193bfb5))


### Refactoring

* **notes:** 🔄 deny unrelated shadowing ([#476](https://github.com/jimmy-guzman/notras/issues/476)) ([f58e9ad](https://github.com/jimmy-guzman/notras/commit/f58e9ad8e10ee8260c9d321bc8627da239847620))

## [0.12.0](https://github.com/jimmy-guzman/notras/compare/v0.11.6...v0.12.0) (2026-11-02)


### ⚠ BREAKING CHANGES

* **ui:** 💥 the title bar drops the view picker, find a note and the mention count; ⌘⇧L and ⌘⇧Y open the note panel

### Features

* **editor:** ✨ mono members & readable fills in diagrams ([#445](https://github.com/jimmy-guzman/notras/issues/445)) ([b78ce31](https://github.com/jimmy-guzman/notras/commit/b78ce31d862cea311754d9707679f5e55e3d3956))
* **tabs:** ✨ attach tabs to the note & hold their width ([#450](https://github.com/jimmy-guzman/notras/issues/450)) ([51f0d3c](https://github.com/jimmy-guzman/notras/commit/51f0d3c469251fea387213cc689c43a0932da8d0))
* **tabs:** ✨ open links beside the note you read ([#455](https://github.com/jimmy-guzman/notras/issues/455)) ([ea54941](https://github.com/jimmy-guzman/notras/commit/ea54941d102c1ee9efeb78390e23d05e7db5e128))
* **tabs:** ✨ separate tabs with dividers ([#463](https://github.com/jimmy-guzman/notras/issues/463)) ([b2dc40a](https://github.com/jimmy-guzman/notras/commit/b2dc40a59aa3f8df7b84dafd9b040409758bde67))
* **ui:** ✨ outline, mentions & tags in a panel ([#458](https://github.com/jimmy-guzman/notras/issues/458)) ([83cfaf5](https://github.com/jimmy-guzman/notras/commit/83cfaf5f6fc1ba6ef8f3e9c97936aeef92e5de96))


### Bug Fixes

* 🐛 explain failure reasons ([#451](https://github.com/jimmy-guzman/notras/issues/451)) ([b8d213a](https://github.com/jimmy-guzman/notras/commit/b8d213a0c8115c5640fda714a8989c63d7beebbd))
* **deps:** 🐛 patch systeminformation advisory ([#452](https://github.com/jimmy-guzman/notras/issues/452)) ([b567114](https://github.com/jimmy-guzman/notras/commit/b56711418d3515f5c7e88b2977b8f23a64d23007))
* **editor:** 🐛 click links & checkboxes inside a selection ([#462](https://github.com/jimmy-guzman/notras/issues/462)) ([6f42138](https://github.com/jimmy-guzman/notras/commit/6f4213836690136fa23988712b558468768de45a))
* **editor:** 🐛 keep text after code or a heading in a list item ([#460](https://github.com/jimmy-guzman/notras/issues/460)) ([4575d4e](https://github.com/jimmy-guzman/notras/commit/4575d4e0d90e4bdcdfa056ebb2615367611b8e75))
* **tabs:** 🐛 center tab titles vertically ([#454](https://github.com/jimmy-guzman/notras/issues/454)) ([ae06b2b](https://github.com/jimmy-guzman/notras/commit/ae06b2bc7b9524ee413d84a657827ae93e91781a))
* **ui:** 🐛 wait before opening tooltips ([#459](https://github.com/jimmy-guzman/notras/issues/459)) ([bbd4cab](https://github.com/jimmy-guzman/notras/commit/bbd4cabf14b92474260bf0bb592f6cd554a01ee3))
* **ui:** 🐛 widen the command palette ([#467](https://github.com/jimmy-guzman/notras/issues/467)) ([0cac52c](https://github.com/jimmy-guzman/notras/commit/0cac52ccc956b944742dfdade48d046ac12fbd5e))

## [0.11.6](https://github.com/jimmy-guzman/notras/compare/v0.11.5...v0.11.6) (2026-10-30)


### Features

* **editor:** ✨ outline headings in the gutter, ⌃⌘↑/↓ to jump ([#442](https://github.com/jimmy-guzman/notras/issues/442)) ([705ee60](https://github.com/jimmy-guzman/notras/commit/705ee6083448c6f7a114078368be82e424fa4741))


### Bug Fixes

* **notes:** 🐛 keep the old notes folder when saving fails ([#441](https://github.com/jimmy-guzman/notras/issues/441)) ([51cf089](https://github.com/jimmy-guzman/notras/commit/51cf08961dad110737a1d0f779ed082dec71bbf8))
* **ui:** 🐛 fade the palette out with its rows unchanged ([#438](https://github.com/jimmy-guzman/notras/issues/438)) ([926e677](https://github.com/jimmy-guzman/notras/commit/926e677c22c1d518ce9cf395e6c45e9d2480bf31))
* **ui:** 🐛 match an open outline button to its hover ([#436](https://github.com/jimmy-guzman/notras/issues/436)) ([0bf23a1](https://github.com/jimmy-guzman/notras/commit/0bf23a1fe367ca67eb007bbf1e45306307eb5712))

## [0.11.5](https://github.com/jimmy-guzman/notras/compare/v0.11.4...v0.11.5) (2026-10-29)


### Features

* **ui:** ✨ run the note to the window's edges ([#434](https://github.com/jimmy-guzman/notras/issues/434)) ([bbc4dc7](https://github.com/jimmy-guzman/notras/commit/bbc4dc7b9023ad55979327a4ac69048e606db2cb))


### Bug Fixes

* **deps:** 🐛 patch rustls and dev tool advisories ([#431](https://github.com/jimmy-guzman/notras/issues/431)) ([9b9d7af](https://github.com/jimmy-guzman/notras/commit/9b9d7af8e93bfe0def7cfb799783227f58dd2ced))
* **editor:** 🐛 keep slash & title menus inside the window ([#435](https://github.com/jimmy-guzman/notras/issues/435)) ([3342e4c](https://github.com/jimmy-guzman/notras/commit/3342e4c632662aa603182c5aa3d53f782c372eee))

## [0.11.4](https://github.com/jimmy-guzman/notras/compare/v0.11.3...v0.11.4) (2026-10-28)


### Features

* **ui:** ✨ pick light, dark or auto on macos ([#428](https://github.com/jimmy-guzman/notras/issues/428)) ([14a195c](https://github.com/jimmy-guzman/notras/commit/14a195c88b025a05a946bc57d2269144006aff6e))
* **ui:** ✨ switch note, source and graph in one picker ([#429](https://github.com/jimmy-guzman/notras/issues/429)) ([3deb89b](https://github.com/jimmy-guzman/notras/commit/3deb89b0f39cb8faa433b4528e94559b7a013ecc))


### Bug Fixes

* **editor:** 🐛 paste task lists as tasks and file names as text ([#426](https://github.com/jimmy-guzman/notras/issues/426)) ([2d05793](https://github.com/jimmy-guzman/notras/commit/2d05793ee640cbf1e5be289eb1bed1f8e46923b4))
* **notes:** 🐛 agree with the editor on titles and links ([#420](https://github.com/jimmy-guzman/notras/issues/420)) ([d1f02c2](https://github.com/jimmy-guzman/notras/commit/d1f02c2dcc264dacbb62d5901a2082678b319559))

## [0.11.3](https://github.com/jimmy-guzman/notras/compare/v0.11.2...v0.11.3) (2026-10-27)


### Features

* **tabs:** ✨ list every open tab w/ ⌘⇧A & never cut one off ([#415](https://github.com/jimmy-guzman/notras/issues/415)) ([ed0ece6](https://github.com/jimmy-guzman/notras/commit/ed0ece6e2592a5be81c3751da23b1cb5f496f1ab))
* **ui:** ✨ recent notes on home ([#417](https://github.com/jimmy-guzman/notras/issues/417)) ([9d9968c](https://github.com/jimmy-guzman/notras/commit/9d9968c5a516f1e4aec59a6ee13527fc5f19a1da))

## [0.11.2](https://github.com/jimmy-guzman/notras/compare/v0.11.1...v0.11.2) (2026-10-25)


### Features

* **editor:** ✨ draw every mermaid diagram type ([#407](https://github.com/jimmy-guzman/notras/issues/407)) ([f660644](https://github.com/jimmy-guzman/notras/commit/f660644c9b54a22a93d132856700709a1caa252b))
* **editor:** ✨ say why an image does not show ([#392](https://github.com/jimmy-guzman/notras/issues/392)) ([8915846](https://github.com/jimmy-guzman/notras/commit/891584604435176c92297dbe14607bcb810d298d))
* **editor:** ✨ show a note's body where ![[note]] sits ([#402](https://github.com/jimmy-guzman/notras/issues/402)) ([fcdd7f6](https://github.com/jimmy-guzman/notras/commit/fcdd7f6e794b083a3aed7953840cc4d4530c6c98))
* **icon:** ✨ draw the icon as a face on the tile ([#414](https://github.com/jimmy-guzman/notras/issues/414)) ([56cd3c3](https://github.com/jimmy-guzman/notras/commit/56cd3c3a063cf792651e070bb1627ef420c6dce8))


### Bug Fixes

* **editor:** 🐛 keep a wikilink when its title holds a bracket ([#406](https://github.com/jimmy-guzman/notras/issues/406)) ([8db1b9a](https://github.com/jimmy-guzman/notras/commit/8db1b9a766311d34ecf493854852a0a4a93afc84))
* **export:** 🐛 keep a tall image on one page in a pdf ([#408](https://github.com/jimmy-guzman/notras/issues/408)) ([82b40e0](https://github.com/jimmy-guzman/notras/commit/82b40e038a8be4b42a27fe013ab159838c2fb8ca))
* **notes:** 🐛 skip an embed when titling a note ([#411](https://github.com/jimmy-guzman/notras/issues/411)) ([c30d4e4](https://github.com/jimmy-guzman/notras/commit/c30d4e42c9bc280b3d41a0145497278975307760))

## [0.11.1](https://github.com/jimmy-guzman/notras/compare/v0.11.0...v0.11.1) (2026-10-20)


### Features

* **tabs:** ✨ show what each tab holds with an icon ([#389](https://github.com/jimmy-guzman/notras/issues/389)) ([647ec05](https://github.com/jimmy-guzman/notras/commit/647ec05a113a3220e5e8e5f89e412fdf967cf0c6))


### Bug Fixes

* **editor:** 🐛 nonce the code block scrollbar's detached root ([#384](https://github.com/jimmy-guzman/notras/issues/384)) ([beabe10](https://github.com/jimmy-guzman/notras/commit/beabe1065efb235ffb6f265944872eab7ac87b96))
* **export:** 🐛 print headings with their block, tables in column ([#387](https://github.com/jimmy-guzman/notras/issues/387)) ([43eb805](https://github.com/jimmy-guzman/notras/commit/43eb805bb1a50fba6ebbcd388fd64046bbe1ef50))
* **ui:** 🐛 put pinned notes first in the browser ([#386](https://github.com/jimmy-guzman/notras/issues/386)) ([3774a2e](https://github.com/jimmy-guzman/notras/commit/3774a2eb3b50ed207c314a020b60d2655caff352))

## [0.11.0](https://github.com/jimmy-guzman/notras/compare/v0.10.7...v0.11.0) (2026-10-18)


### ⚠ BREAKING CHANGES

* **ui:** 💥 the word count is gone

### Features

* **editor:** ✨ give tables the editor's scrollbar ([#377](https://github.com/jimmy-guzman/notras/issues/377)) ([319e1d7](https://github.com/jimmy-guzman/notras/commit/319e1d7de814e75d8354e297c41e6dbdab696268))
* **editor:** ✨ grow a wide table past the column ([#382](https://github.com/jimmy-guzman/notras/issues/382)) ([9db4180](https://github.com/jimmy-guzman/notras/commit/9db4180703ead0787ef2e66e7bff5e017248331d))
* **editor:** ✨ open a diagram in a zoomable viewer ([#376](https://github.com/jimmy-guzman/notras/issues/376)) ([8517082](https://github.com/jimmy-guzman/notras/commit/851708254db32113d29ffc3a46c77b63a93313ad))
* **ui:** ✨ give the note the window under one bar ([#378](https://github.com/jimmy-guzman/notras/issues/378)) ([6688712](https://github.com/jimmy-guzman/notras/commit/6688712312991b61fd6afed1124cc96783472667))


### Bug Fixes

* **editor:** 🐛 give code blocks the editor's scrollbar ([#383](https://github.com/jimmy-guzman/notras/issues/383)) ([3a480ff](https://github.com/jimmy-guzman/notras/commit/3a480ffcf2d7d7d1e74af6b7ed7d86f66afb3e63))


### Refactoring

* **ui:** 🔄 move browser toggle to status bar ([#372](https://github.com/jimmy-guzman/notras/issues/372)) ([c49ada0](https://github.com/jimmy-guzman/notras/commit/c49ada0425157ff164b074d1566c61cd13e12c01))

## [0.10.7](https://github.com/jimmy-guzman/notras/compare/v0.10.6...v0.10.7) (2026-10-15)


### Bug Fixes

* **editor:** 🐛 autolink a paste that lands late ([#364](https://github.com/jimmy-guzman/notras/issues/364)) ([ae5aedb](https://github.com/jimmy-guzman/notras/commit/ae5aedb8782316d4efd0d9e4b4f31a792e7f9402))
* **editor:** 🐛 keep crlf line endings on save ([#361](https://github.com/jimmy-guzman/notras/issues/361)) ([87a7870](https://github.com/jimmy-guzman/notras/commit/87a787063a6632c01a9c13e94997b67f331f8208))
* **editor:** 🐛 keep tab inside the note ([#363](https://github.com/jimmy-guzman/notras/issues/363)) ([5150e17](https://github.com/jimmy-guzman/notras/commit/5150e178f3d43c768141a6fad24c7f173ed46bb1))

## [0.10.6](https://github.com/jimmy-guzman/notras/compare/v0.10.5...v0.10.6) (2026-10-12)


### Bug Fixes

* **editor:** 🐛 keep link definitions when a note saves ([#353](https://github.com/jimmy-guzman/notras/issues/353)) ([9a5fa0f](https://github.com/jimmy-guzman/notras/commit/9a5fa0f30f328bf56425a00f81d0cebd0ebe1023))
* **editor:** 🐛 keep pastes in their original order ([#357](https://github.com/jimmy-guzman/notras/issues/357)) ([8416ae8](https://github.com/jimmy-guzman/notras/commit/8416ae89116aff3fe0aec8d9796efc7b3c027738))
* **editor:** 🐛 keep the newline a note ends on ([#358](https://github.com/jimmy-guzman/notras/issues/358)) ([567c7fb](https://github.com/jimmy-guzman/notras/commit/567c7fb9f5bf2cb88448043470a88bf4fa4a3fb2))
* **editor:** 🐛 nest list children with tab in source ([#360](https://github.com/jimmy-guzman/notras/issues/360)) ([37f6212](https://github.com/jimmy-guzman/notras/commit/37f6212256bc1940dfc52ed59255e5e912f2dd58))
* **editor:** 🐛 preserve tasks and heading links ([#332](https://github.com/jimmy-guzman/notras/issues/332)) ([cc63271](https://github.com/jimmy-guzman/notras/commit/cc63271cc923d17168d0662a2da6a42fe4d4b340))

## [0.10.5](https://github.com/jimmy-guzman/notras/compare/v0.10.4...v0.10.5) (2026-10-08)


### Features

* **editor:** ✨ keep markdown you did not edit as written ([#322](https://github.com/jimmy-guzman/notras/issues/322)) ([5bbd0c5](https://github.com/jimmy-guzman/notras/commit/5bbd0c58c953dc19da8d5256bbe4d3a2b643122a))
* **editor:** ✨ see, open and resize images in a note ([#324](https://github.com/jimmy-guzman/notras/issues/324)) ([fac462c](https://github.com/jimmy-guzman/notras/commit/fac462cf7b1b8de5d7c4cac31e409c46af41d836))


### Bug Fixes

* **editor:** 🐛 stop a reopened review from saving twice ([#327](https://github.com/jimmy-guzman/notras/issues/327)) ([cb08132](https://github.com/jimmy-guzman/notras/commit/cb081326b46f7f8b8c996b5a46d859a898490029))

## [0.10.4](https://github.com/jimmy-guzman/notras/compare/v0.10.3...v0.10.4) (2026-10-04)


### Features

* **search:** ✨ open search results at their match ([#303](https://github.com/jimmy-guzman/notras/issues/303)) ([13b7b73](https://github.com/jimmy-guzman/notras/commit/13b7b734ba4d718c286d29a2e057b2f082af6483))


### Bug Fixes

* **editor:** 🐛 avoid rebuilding the view on teardown ([#307](https://github.com/jimmy-guzman/notras/issues/307)) ([7d7df4c](https://github.com/jimmy-guzman/notras/commit/7d7df4cf18f72e6db52d56f6836737baba4ff2dd))
* **editor:** 🐛 build code blocks in their final shape ([#310](https://github.com/jimmy-guzman/notras/issues/310)) ([fefec77](https://github.com/jimmy-guzman/notras/commit/fefec7779f35a583fad7bb98bdfce5af30bdaefd))
* **editor:** 🐛 draw xy charts in the app's inks ([#308](https://github.com/jimmy-guzman/notras/issues/308)) ([7ed8681](https://github.com/jimmy-guzman/notras/commit/7ed8681b0dbb5389bae70a3b80b431431e76437d))
* **editor:** 🐛 keep find fast in long notes ([#311](https://github.com/jimmy-guzman/notras/issues/311)) ([87d2d48](https://github.com/jimmy-guzman/notras/commit/87d2d48add5105dc1be19be924159ee087b1901b))
* **editor:** 🐛 open a large note with one build ([#309](https://github.com/jimmy-guzman/notras/issues/309)) ([cf51fe9](https://github.com/jimmy-guzman/notras/commit/cf51fe9962e00421affa73dd926cf3ce2519f4a6))
* **editor:** 🐛 open a note without a blank flash ([#306](https://github.com/jimmy-guzman/notras/issues/306)) ([348d648](https://github.com/jimmy-guzman/notras/commit/348d648e4713ee49eae198cf9e18f87fe881ef68))

## [0.10.3](https://github.com/jimmy-guzman/notras/compare/v0.10.2...v0.10.3) (2026-10-02)


### Bug Fixes

* **editor:** 🐛 highlight ⌘A selections evenly in every block ([#301](https://github.com/jimmy-guzman/notras/issues/301)) ([a08ef97](https://github.com/jimmy-guzman/notras/commit/a08ef9737fd5dba1c76ab5d66f65df1b642f5a65))
* **editor:** 🐛 keep a selected note responsive ([#297](https://github.com/jimmy-guzman/notras/issues/297)) ([1076897](https://github.com/jimmy-guzman/notras/commit/10768978eeaa95daf5c77c4c74df27fcba7012a1))
* **editor:** 🐛 space a list after a list like its items ([#300](https://github.com/jimmy-guzman/notras/issues/300)) ([50ab222](https://github.com/jimmy-guzman/notras/commit/50ab222e1fd6e46a6a402760459d6b16965388d4))

## [0.10.2](https://github.com/jimmy-guzman/notras/compare/v0.10.1...v0.10.2) (2026-09-29)


### Bug Fixes

* **editor:** 🐛 copy a code block's code w/o its fence ([#295](https://github.com/jimmy-guzman/notras/issues/295)) ([3cdcafa](https://github.com/jimmy-guzman/notras/commit/3cdcafac7b0c6dc9b8824cfa771de8506f7333df))

## [0.10.1](https://github.com/jimmy-guzman/notras/compare/v0.10.0...v0.10.1) (2026-09-27)


### Bug Fixes

* **editor:** 🐛 copy a code block with its fence ([#290](https://github.com/jimmy-guzman/notras/issues/290)) ([f3f6e7d](https://github.com/jimmy-guzman/notras/commit/f3f6e7d0ddbf062019f7b78c435236c9e9e87758))
* **editor:** 🐛 draw diagrams in a note's first paint ([#291](https://github.com/jimmy-guzman/notras/issues/291)) ([0490a4d](https://github.com/jimmy-guzman/notras/commit/0490a4dd0c5969b03d3abc300f65d4428b75a1fc))

## [0.10.0](https://github.com/jimmy-guzman/notras/compare/v0.9.1...v0.10.0) (2026-09-27)


### ⚠ BREAKING CHANGES

* **editor:** 💥 focus mode and ⌘D are gone

### Features

* **editor:** ✨ draw mermaid fences as diagrams ([#285](https://github.com/jimmy-guzman/notras/issues/285)) ([ce37155](https://github.com/jimmy-guzman/notras/commit/ce37155d1e32e62b8ac1a99311eaee70269e8747))
* **editor:** ✨ drop focus mode ([#286](https://github.com/jimmy-guzman/notras/issues/286)) ([c0a977a](https://github.com/jimmy-guzman/notras/commit/c0a977a1c44786a3d67ff6fc2db6169609dbbd7d))
* **editor:** ✨ paste one line from a code editor inline ([#280](https://github.com/jimmy-guzman/notras/issues/280)) ([15715ed](https://github.com/jimmy-guzman/notras/commit/15715ed445ed1a0e175fe6827be04b222804e30c)), closes [#267](https://github.com/jimmy-guzman/notras/issues/267)
* **editor:** ✨ paste plain text with ⌘⌥⇧V ([#284](https://github.com/jimmy-guzman/notras/issues/284)) ([30eb94d](https://github.com/jimmy-guzman/notras/commit/30eb94dfec047fef13a872cbaf0f5bf965833fb2)), closes [#265](https://github.com/jimmy-guzman/notras/issues/265)
* **export:** ✨ print code and diagrams on the dark card ([#289](https://github.com/jimmy-guzman/notras/issues/289)) ([98851e0](https://github.com/jimmy-guzman/notras/commit/98851e037753500eda6bce4c9dec631112e1a003))


### Bug Fixes

* 🐛 open in dark mode without a white frame ([#288](https://github.com/jimmy-guzman/notras/issues/288)) ([990ae04](https://github.com/jimmy-guzman/notras/commit/990ae0402fdc64299fb37f17d76249751a4e5330))
* **editor:** 🐛 color an edited fence before the mount backlog ([#281](https://github.com/jimmy-guzman/notras/issues/281)) ([b3070f5](https://github.com/jimmy-guzman/notras/commit/b3070f5d443a28a84083e03b038ac42d696bd3b4)), closes [#247](https://github.com/jimmy-guzman/notras/issues/247)
* **editor:** 🐛 paste text or a table copied beside an image ([#278](https://github.com/jimmy-guzman/notras/issues/278)) ([e02cb98](https://github.com/jimmy-guzman/notras/commit/e02cb989a2e9ee4003a62834dd1c95a413cede55)), closes [#266](https://github.com/jimmy-guzman/notras/issues/266)
* **editor:** 🐛 read numbered and task lists as github does ([#277](https://github.com/jimmy-guzman/notras/issues/277)) ([9238a9b](https://github.com/jimmy-guzman/notras/commit/9238a9b2e0fb9f98a04f932697dbfbf525a10e65)), closes [#272](https://github.com/jimmy-guzman/notras/issues/272)
* **editor:** 🐛 save &lt; &gt; & and list blocks as you typed them ([#273](https://github.com/jimmy-guzman/notras/issues/273)) ([c731cae](https://github.com/jimmy-guzman/notras/commit/c731cae087405e1b2212567223cfa6c60a0f0749))
* **editor:** 🐛 switch tabs beside a long note without a pause ([#279](https://github.com/jimmy-guzman/notras/issues/279)) ([f26c3bb](https://github.com/jimmy-guzman/notras/commit/f26c3bb305b26203983136fd77741bb56ee421c8)), closes [#254](https://github.com/jimmy-guzman/notras/issues/254) [#246](https://github.com/jimmy-guzman/notras/issues/246)
* **export:** 🐛 color code in a pdf exported right after opening ([#275](https://github.com/jimmy-guzman/notras/issues/275)) ([8b73b5b](https://github.com/jimmy-guzman/notras/commit/8b73b5b5f4f782494029f1917957783b2c91313e)), closes [#244](https://github.com/jimmy-guzman/notras/issues/244)
* **tabs:** 🐛 follow open files when the notes folder changes ([#276](https://github.com/jimmy-guzman/notras/issues/276)) ([3525300](https://github.com/jimmy-guzman/notras/commit/3525300773d827444fe19dce15ee88a426c4fcad)), closes [#263](https://github.com/jimmy-guzman/notras/issues/263)


### Refactoring

* **tabs:** 🔄 flush every tab on blur from one listener ([#282](https://github.com/jimmy-guzman/notras/issues/282)) ([ec8ebee](https://github.com/jimmy-guzman/notras/commit/ec8ebee49dd5af19e6c1c4b5d61d7a94bb54488b)), closes [#261](https://github.com/jimmy-guzman/notras/issues/261)

## [0.9.1](https://github.com/jimmy-guzman/notras/compare/v0.9.0...v0.9.1) (2026-09-25)


### Bug Fixes

* **editor:** 🐛 copy/paste text & images as you see them ([#269](https://github.com/jimmy-guzman/notras/issues/269)) ([8acf1bb](https://github.com/jimmy-guzman/notras/commit/8acf1bba6af3ef65f90815db8fec5138c50a2ea7))

## [0.9.0](https://github.com/jimmy-guzman/notras/compare/v0.8.0...v0.9.0) (2026-09-24)


### ⚠ BREAKING CHANGES

* **notes:** 💥 Capture no longer saves to inbox/, and folder:/ matches nothing.

### Features

* **browser:** ✨ add visual note browsing ([#258](https://github.com/jimmy-guzman/notras/issues/258)) ([70a80c4](https://github.com/jimmy-guzman/notras/commit/70a80c41c7af4c7b7d0efcf822a1f876031ed5bf))
* **notes:** ✨ save every new note to one place ([#262](https://github.com/jimmy-guzman/notras/issues/262)) ([6ac9364](https://github.com/jimmy-guzman/notras/commit/6ac93648a4f103139a75c764656652681ba771b7))


### Bug Fixes

* **storage:** 🐛 keep working when saved state fails ([#264](https://github.com/jimmy-guzman/notras/issues/264)) ([507b54e](https://github.com/jimmy-guzman/notras/commit/507b54eeeb9127c68886e8399976ac3ca2126cc3)), closes [#259](https://github.com/jimmy-guzman/notras/issues/259)

## [0.8.0](https://github.com/jimmy-guzman/notras/compare/v0.7.0...v0.8.0) (2026-09-22)


### ⚠ BREAKING CHANGES

* **palette:** 💥 Recent notes and startup now prefer last choice over last save.

### Features

* **palette:** ✨ remember recent notes and commands ([#255](https://github.com/jimmy-guzman/notras/issues/255)) ([1e7c29b](https://github.com/jimmy-guzman/notras/commit/1e7c29baaf376eaab6fe6077c2d30265cc81bd05))


### Bug Fixes

* **editor:** 🐛 tighten link clicks & delay previews ([#256](https://github.com/jimmy-guzman/notras/issues/256)) ([d2398b9](https://github.com/jimmy-guzman/notras/commit/d2398b983de40e835be88157e19f038b00081f6a))

## [0.7.0](https://github.com/jimmy-guzman/notras/compare/v0.6.1...v0.7.0) (2026-09-20)


### ⚠ BREAKING CHANGES

* **tabs:** 💥 ⌘T no longer opens a new note; use ⌘N.

### Features

* ✨ new theme and icon ([#223](https://github.com/jimmy-guzman/notras/issues/223)) ([10c2fbc](https://github.com/jimmy-guzman/notras/commit/10c2fbcd617a0286869388e282465bbfad7c4ae1))
* **tabs:** ✨ keep a new note off disk until typed ([#251](https://github.com/jimmy-guzman/notras/issues/251)) ([dc8ea5f](https://github.com/jimmy-guzman/notras/commit/dc8ea5ffa8d821414e30bfae1b5746c370a3106c))
* **ui:** ✨ pin with ⌘⇧D, find notes from the title bar ([2c1b4c6](https://github.com/jimmy-guzman/notras/commit/2c1b4c665c7bad3c9e126b0d2c4fb6528735afc9))


### Bug Fixes

* **editor:** 🐛 keep long notes responsive while coloring ([#245](https://github.com/jimmy-guzman/notras/issues/245)) ([40c949a](https://github.com/jimmy-guzman/notras/commit/40c949a4dc3cd89f76aa40f2414001ab603fc80b)), closes [#241](https://github.com/jimmy-guzman/notras/issues/241)
* **editor:** 🐛 keep raw html through a save ([#234](https://github.com/jimmy-guzman/notras/issues/234)) ([566c185](https://github.com/jimmy-guzman/notras/commit/566c1851ad722d6bb62daed4d31f5a27d3377f64)), closes [#229](https://github.com/jimmy-guzman/notras/issues/229)
* **editor:** 🐛 keep rich mode responsive on long notes ([#248](https://github.com/jimmy-guzman/notras/issues/248)) ([c1e1fec](https://github.com/jimmy-guzman/notras/commit/c1e1fec202a0344c864c54ffa344a17d2db1acef)), closes [#242](https://github.com/jimmy-guzman/notras/issues/242)
* **editor:** 🐛 keep source mode responsive on long notes ([#243](https://github.com/jimmy-guzman/notras/issues/243)) ([14c8846](https://github.com/jimmy-guzman/notras/commit/14c884675423c51b9c2aaa8e3df8cde0b6b73489)), closes [#240](https://github.com/jimmy-guzman/notras/issues/240)
* **editor:** 🐛 land the caret after shift+enter ([#220](https://github.com/jimmy-guzman/notras/issues/220)) ([c991b56](https://github.com/jimmy-guzman/notras/commit/c991b56219477201a04f7df47d66482df101e70b))
* **editor:** 🐛 open long notes without a stall ([#225](https://github.com/jimmy-guzman/notras/issues/225)) ([33e5dd8](https://github.com/jimmy-guzman/notras/commit/33e5dd81e283bf037936ca68bb340d47400d3d29))
* **editor:** 🐛 parse a long note in linear time ([#236](https://github.com/jimmy-guzman/notras/issues/236)) ([f799476](https://github.com/jimmy-guzman/notras/commit/f79947647d7b15f3eb4370091d12eceb86c61136)), closes [#230](https://github.com/jimmy-guzman/notras/issues/230)
* **editor:** 🐛 stop adjacent tables growing on every save ([#238](https://github.com/jimmy-guzman/notras/issues/238)) ([4bb5217](https://github.com/jimmy-guzman/notras/commit/4bb5217f884c706eeacfdaf6171d316412488a2e)), closes [#231](https://github.com/jimmy-guzman/notras/issues/231)
* **editor:** 🐛 stop converting the caret on every keystroke ([#232](https://github.com/jimmy-guzman/notras/issues/232)) ([e232e0c](https://github.com/jimmy-guzman/notras/commit/e232e0c8119b19f5d367459b6334ed4f22aff3cd)), closes [#227](https://github.com/jimmy-guzman/notras/issues/227)
* **tabs:** 🐛 keep long notes open across tab switches ([#253](https://github.com/jimmy-guzman/notras/issues/253)) ([f61287d](https://github.com/jimmy-guzman/notras/commit/f61287dbd1b68cd9dae43cd0f81f5f89d0d9fe9f)), closes [#250](https://github.com/jimmy-guzman/notras/issues/250)
* **tabs:** 🐛 restore tabs without mounting them all ([#226](https://github.com/jimmy-guzman/notras/issues/226)) ([204a120](https://github.com/jimmy-guzman/notras/commit/204a12099d5ae64597ffd56aea1aa87710c99cc9))
* **ui:** 🐛 drop the save glyph for a failed-save alert ([#222](https://github.com/jimmy-guzman/notras/issues/222)) ([e4e96e8](https://github.com/jimmy-guzman/notras/commit/e4e96e85409a1cfe405be528618c966bdb91b944))
* **ui:** 🐛 highlight code off the ui thread ([#216](https://github.com/jimmy-guzman/notras/issues/216)) ([fbd04a9](https://github.com/jimmy-guzman/notras/commit/fbd04a9156ae2e3a60e017e754cb77a73e5ffa0a)), closes [#196](https://github.com/jimmy-guzman/notras/issues/196)
* **ui:** 🐛 keep the viewport on tab return ([#218](https://github.com/jimmy-guzman/notras/issues/218)) ([4cddbbc](https://github.com/jimmy-guzman/notras/commit/4cddbbc0437c65f545159b8d469e6f5083f47983)), closes [#197](https://github.com/jimmy-guzman/notras/issues/197)
* **ui:** 🐛 let the note fill its frame ([#224](https://github.com/jimmy-guzman/notras/issues/224)) ([2dc10dd](https://github.com/jimmy-guzman/notras/commit/2dc10dd57648bf4d6e4606cb3ac7fe990a1e10fb))
* **ui:** 🐛 ride the scrollbar on the frame's edge ([#221](https://github.com/jimmy-guzman/notras/issues/221)) ([92bcaa7](https://github.com/jimmy-guzman/notras/commit/92bcaa734170a39208750d89e1428315a0cbee7a))


### Refactoring

* **ui:** 🔄 own the shadcn components ([#214](https://github.com/jimmy-guzman/notras/issues/214)) ([fb22eee](https://github.com/jimmy-guzman/notras/commit/fb22eee4fb227d92273e6bb12e2fcfbee2f052fb))

## [0.6.1](https://github.com/jimmy-guzman/notras/compare/v0.6.0...v0.6.1) (2026-09-16)


### Features

* **notes:** ✨ unify note titles and filenames ([#200](https://github.com/jimmy-guzman/notras/issues/200)) ([67ad467](https://github.com/jimmy-guzman/notras/commit/67ad46798c00afb90db2bf0d02decdc4b062ed50))
* **ui:** ✨ adopt compact nova chrome ([#207](https://github.com/jimmy-guzman/notras/issues/207)) ([9e64d70](https://github.com/jimmy-guzman/notras/commit/9e64d70bdaebdda3ed7a69a19c310d4dbdaf09f9))
* **ui:** ✨ case copy by role ([#213](https://github.com/jimmy-guzman/notras/issues/213)) ([f5f270b](https://github.com/jimmy-guzman/notras/commit/f5f270b16151880c7e42ff9ad7d49ca0d304b8ca))
* **ui:** ✨ export a note as a pdf ([#212](https://github.com/jimmy-guzman/notras/issues/212)) ([f22198f](https://github.com/jimmy-guzman/notras/commit/f22198fcf12f0083f091f01352b42e5885669673))
* **ui:** ✨ make chrome controls consistent ([#209](https://github.com/jimmy-guzman/notras/issues/209)) ([4de4ec4](https://github.com/jimmy-guzman/notras/commit/4de4ec4bd6b46074d6e23c9aac276ea6dd79839b))


### Bug Fixes

* **ui:** 🐛 rank pinned notes by exact title & pinned ([#210](https://github.com/jimmy-guzman/notras/issues/210)) ([391a37c](https://github.com/jimmy-guzman/notras/commit/391a37c9712f5c2201f88fe8b3e1b5c8256a745a))


### Performance

* ⚡️ scope tailwind scan & quiet chunk warning  ([#206](https://github.com/jimmy-guzman/notras/issues/206)) ([c6aacee](https://github.com/jimmy-guzman/notras/commit/c6aacee3474600a3df6eaa6a3a04e92ec05767b4))


### Refactoring

* 🔄 adopt react compiler ([#205](https://github.com/jimmy-guzman/notras/issues/205)) ([ed10083](https://github.com/jimmy-guzman/notras/commit/ed10083412ec6daed8f235198f5a088da8c2b9d3))
* 🔄 migrate to oxc ([#204](https://github.com/jimmy-guzman/notras/issues/204)) ([a25fab9](https://github.com/jimmy-guzman/notras/commit/a25fab9d1426e8938ca379f431abf8bcf225d92f))
* 🔄 simpler palette ([37840d0](https://github.com/jimmy-guzman/notras/commit/37840d0ea2262dc2159a19ba6d1410c6cb9950c0))
* **app:** 🔄 drop tanstack router ([#202](https://github.com/jimmy-guzman/notras/issues/202)) ([f9a0b47](https://github.com/jimmy-guzman/notras/commit/f9a0b47b62f5674f2f54a9757ec29d7fd4362cd6))
* **ui:** 🔄 drop the middot & reading time ([#208](https://github.com/jimmy-guzman/notras/issues/208)) ([4412b3d](https://github.com/jimmy-guzman/notras/commit/4412b3d2003f8239de258e9baf6caa5ccab20887))

## [0.6.0](https://github.com/jimmy-guzman/notras/compare/v0.5.0...v0.6.0) (2026-09-14)


### ⚠ BREAKING CHANGES

* 💥 macos 25 and older can no longer run notras

### Features

* ✨ keep note operations responsive during indexing ([#184](https://github.com/jimmy-guzman/notras/issues/184)) ([a8ce10b](https://github.com/jimmy-guzman/notras/commit/a8ce10bdfc077ee7b6ba6b0d7da592f3b14a6a7a)), closes [#180](https://github.com/jimmy-guzman/notras/issues/180)
* ✨ preserve external edits that overlap unsaved ([#186](https://github.com/jimmy-guzman/notras/issues/186)) ([54a1795](https://github.com/jimmy-guzman/notras/commit/54a1795a7ece9ee60783058a87e649208fce9a06)), closes [#177](https://github.com/jimmy-guzman/notras/issues/177)
* ✨ require macos 26 ([#191](https://github.com/jimmy-guzman/notras/issues/191)) ([981a66c](https://github.com/jimmy-guzman/notras/commit/981a66c149ea2a100df6c66822d0836c7f51d4af))
* ✨ resolve relative destinations against the file ([#189](https://github.com/jimmy-guzman/notras/issues/189)) ([06daaff](https://github.com/jimmy-guzman/notras/commit/06daaff24ab55b36226d5c141787b3eefe8aac80))
* **tabs:** ✨ shape tabs as chrome items ([#188](https://github.com/jimmy-guzman/notras/issues/188)) ([22f5ae2](https://github.com/jimmy-guzman/notras/commit/22f5ae2ad412a72b6e2cb7fde14bd3933e98ae79))
* **titlebar:** ✨ drag the window from any unused space ([#193](https://github.com/jimmy-guzman/notras/issues/193)) ([0188de5](https://github.com/jimmy-guzman/notras/commit/0188de5daac60003dfa9f4735ff8e9a150d168b1))


### Bug Fixes

* 🐛 bind library io to validated folders ([#185](https://github.com/jimmy-guzman/notras/issues/185)) ([eda61fb](https://github.com/jimmy-guzman/notras/commit/eda61fbad9e8824875247900c3451778be5f2e2b)), closes [#178](https://github.com/jimmy-guzman/notras/issues/178)
* 🐛 index writes that land while a folder switch prepares ([#187](https://github.com/jimmy-guzman/notras/issues/187)) ([9beb4f7](https://github.com/jimmy-guzman/notras/commit/9beb4f71b43752531d6a2f904ef2289f8461d57e)), closes [#183](https://github.com/jimmy-guzman/notras/issues/183)
* **editor:** 🐛 lift the dim under a cross-block selection ([#190](https://github.com/jimmy-guzman/notras/issues/190)) ([a9d12b7](https://github.com/jimmy-guzman/notras/commit/a9d12b758283ddd9cbbba8e241f2ad3213462701)), closes [#167](https://github.com/jimmy-guzman/notras/issues/167)
* **editor:** 🐛 open an existing note at its top ([#192](https://github.com/jimmy-guzman/notras/issues/192)) ([cb539b3](https://github.com/jimmy-guzman/notras/commit/cb539b3f04d00b271008efc07687aaa4233590f7))


### Refactoring

* 🔄 move the note backend into rust ([#179](https://github.com/jimmy-guzman/notras/issues/179)) ([a7be505](https://github.com/jimmy-guzman/notras/commit/a7be505710beed691486f19f31f839dff1359e4b))

## [0.5.0](https://github.com/jimmy-guzman/notras/compare/v0.4.0...v0.5.0) (2026-09-10)


### ⚠ BREAKING CHANGES

* 💥 graph view shortcut is now `cmd+alt+g`

### Features

* ✨ add palette filters and note find ([#174](https://github.com/jimmy-guzman/notras/issues/174)) ([e332858](https://github.com/jimmy-guzman/notras/commit/e3328582d7dd8263ffdc2aeec1dccf21d9857620))


### Bug Fixes

* 🐛 eliminate duplicate scrollbars & scroll stutter ([#163](https://github.com/jimmy-guzman/notras/issues/163)) ([ef32871](https://github.com/jimmy-guzman/notras/commit/ef32871bfcbae944320fd9f013da2ba42d255208))

## [0.4.0](https://github.com/jimmy-guzman/notras/compare/v0.3.1...v0.4.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* 💥 typewriter mode is now part of focus mode

### Features

* ✨ code blocks preserve language metadata ([#161](https://github.com/jimmy-guzman/notras/issues/161)) ([36f6a11](https://github.com/jimmy-guzman/notras/commit/36f6a11bd5e760fc33043ac33e9abf37e3ece641))
* ✨ fold typewriter scrolling into focus mode ([#162](https://github.com/jimmy-guzman/notras/issues/162)) ([f8a8fa9](https://github.com/jimmy-guzman/notras/commit/f8a8fa9fdaf474115a1629936a0a0d7e0d86b649))
* ✨ refresh theme, logo, and syntax ([#160](https://github.com/jimmy-guzman/notras/issues/160)) ([12a34be](https://github.com/jimmy-guzman/notras/commit/12a34be806673df94fe362783a7b1153b2546b8c))


### Bug Fixes

* 🐛 prevent elastic scrolling on window ([#158](https://github.com/jimmy-guzman/notras/issues/158)) ([5ccaa8d](https://github.com/jimmy-guzman/notras/commit/5ccaa8dd6e6133b69b109b98c124d63eac147b87))

## [0.3.1](https://github.com/jimmy-guzman/notras/compare/v0.3.0...v0.3.1) (2026-09-08)


### Features

* ✨ add drag and drop blocks or selections ([#139](https://github.com/jimmy-guzman/notras/issues/139)) ([d5e8c9d](https://github.com/jimmy-guzman/notras/commit/d5e8c9d36f603c9533bef1842fae924d9c984581))
* ✨ add graph hubs ([#154](https://github.com/jimmy-guzman/notras/issues/154)) ([51ad113](https://github.com/jimmy-guzman/notras/commit/51ad1132bf65e0c6cfb35f0f4969c2669ec753fa))
* ✨ add graph view ([#153](https://github.com/jimmy-guzman/notras/issues/153)) ([61a611a](https://github.com/jimmy-guzman/notras/commit/61a611a1246519836facf2e4f4bb07a7b877b8a1))
* ✨ add mentions (backlinks) ([#151](https://github.com/jimmy-guzman/notras/issues/151)) ([ff068ea](https://github.com/jimmy-guzman/notras/commit/ff068eaca673bb9936e2c26c2cccf997ff11b347))
* ✨ count a bare title as a mention ([#152](https://github.com/jimmy-guzman/notras/issues/152)) ([0d0dc2c](https://github.com/jimmy-guzman/notras/commit/0d0dc2c25838196dfed2be6362c1b57fb83f753f))
* ✨ more consistent editor presentation ([#156](https://github.com/jimmy-guzman/notras/issues/156)) ([0d43d19](https://github.com/jimmy-guzman/notras/commit/0d43d197bceee6b28c1a719ac1a2b0c809c62748))
* ✨ new app tagline ([#148](https://github.com/jimmy-guzman/notras/issues/148)) ([deb94f9](https://github.com/jimmy-guzman/notras/commit/deb94f9cd176a477e50dc323a231c92d5edd755f))
* ✨ reach every tab action from the keyboard  ([#149](https://github.com/jimmy-guzman/notras/issues/149)) ([6484fe5](https://github.com/jimmy-guzman/notras/commit/6484fe572c9908ccb840519ecc57b8412f06f878))


### Bug Fixes

* 🐛  index markdown files whatever the extension case ([#144](https://github.com/jimmy-guzman/notras/issues/144)) ([2a81b97](https://github.com/jimmy-guzman/notras/commit/2a81b97f2a18c736b2668f3bbe3ae125808d5845)), closes [#114](https://github.com/jimmy-guzman/notras/issues/114)
* 🐛 bump deps ([8fcbf9e](https://github.com/jimmy-guzman/notras/commit/8fcbf9edf230a83b5d14b3175211b0fa03550d4a))
* 🐛 copy path is full path ([#150](https://github.com/jimmy-guzman/notras/issues/150)) ([3738979](https://github.com/jimmy-guzman/notras/commit/3738979472df5b7d2e8ce8490a94342b2c925a40))
* 🐛 enforce the 120 cap on filenames ([#142](https://github.com/jimmy-guzman/notras/issues/142)) ([43631b7](https://github.com/jimmy-guzman/notras/commit/43631b7705f66906770ce79ddfc18c0e939c0af9)), closes [#117](https://github.com/jimmy-guzman/notras/issues/117)
* 🐛 focus affordance on hand written controls ([#147](https://github.com/jimmy-guzman/notras/issues/147)) ([39f8bd2](https://github.com/jimmy-guzman/notras/commit/39f8bd29365dc2a95a75b758e9165864d9fb228a))
* 🐛 make every error say what failed and why ([#146](https://github.com/jimmy-guzman/notras/issues/146)) ([f0e1974](https://github.com/jimmy-guzman/notras/commit/f0e19748226b26abe61b6049ebe289d83bb69f5b))
* 🐛 open with inside the vault opens a note ([#143](https://github.com/jimmy-guzman/notras/issues/143)) ([4787cc5](https://github.com/jimmy-guzman/notras/commit/4787cc5c874fa2d67b398550db4ef6defb7f7b91))
* 🐛 resolve symlinks before classifying open with ([#145](https://github.com/jimmy-guzman/notras/issues/145)) ([ec40684](https://github.com/jimmy-guzman/notras/commit/ec40684444d5efa2edd332fb76dec763de04a815))

## [0.3.0](https://github.com/jimmy-guzman/notras/compare/v0.2.2...v0.3.0) (2026-09-01)


### ⚠ BREAKING CHANGES

* 💥 palette is now cmd+p & shift+cmd+p, raw mode is now cmd+e

### Features

* ✨ add keys to command palette ([#135](https://github.com/jimmy-guzman/notras/issues/135)) ([24a93af](https://github.com/jimmy-guzman/notras/commit/24a93af4de2aa5fa6ed66b209887766566de965f))
* ✨ split palette find and actions ([#136](https://github.com/jimmy-guzman/notras/issues/136)) ([5e7b86e](https://github.com/jimmy-guzman/notras/commit/5e7b86e9c2a95951a939752764dd5552a010824c))


### Bug Fixes

* 🐛 strikethrough does not escape ([#137](https://github.com/jimmy-guzman/notras/issues/137)) ([ecefaf8](https://github.com/jimmy-guzman/notras/commit/ecefaf858144fe294166afbd3271dcf4cfcec5ee))


### Refactoring

* 🔄 use tanstack hotkeys ([#130](https://github.com/jimmy-guzman/notras/issues/130)) ([6c957a9](https://github.com/jimmy-guzman/notras/commit/6c957a9def539499a3c567eb33ba745f266d8da1))
* 🔄 use tanstack pacer for debounce ([#129](https://github.com/jimmy-guzman/notras/issues/129)) ([f6736e5](https://github.com/jimmy-guzman/notras/commit/f6736e5421b4403fcef7d6cdeec71fa9eddadc98))
* 🔄 use tanstack query for reads & writes ([#127](https://github.com/jimmy-guzman/notras/issues/127)) ([1e88fab](https://github.com/jimmy-guzman/notras/commit/1e88fab6c2dc0faf77222529588567e747be8521))
* 🔄 use tanstack store ([#133](https://github.com/jimmy-guzman/notras/issues/133)) ([5626377](https://github.com/jimmy-guzman/notras/commit/5626377cbd176b8fb5b1c68c10e2897b3c08cdcd))

## [0.2.2](https://github.com/jimmy-guzman/notras/compare/v0.2.1...v0.2.2) (2026-08-31)


### Bug Fixes

* 🐛 align tauri js packages with their crates ([#125](https://github.com/jimmy-guzman/notras/issues/125)) ([41c8dd0](https://github.com/jimmy-guzman/notras/commit/41c8dd0d4e905e248cab0c8d806c6ecaac1c8447))

## [0.2.1](https://github.com/jimmy-guzman/notras/compare/v0.2.0...v0.2.1) (2026-08-31)


### Features

* ✨ single tab now drags window ([#112](https://github.com/jimmy-guzman/notras/issues/112)) ([37265ed](https://github.com/jimmy-guzman/notras/commit/37265ed837848fea88286f16c476a7e43181b548))


### Bug Fixes

* 🐛 bump deps ([#123](https://github.com/jimmy-guzman/notras/issues/123)) ([4494f17](https://github.com/jimmy-guzman/notras/commit/4494f17bc8b37eaca2d6e417f44a4c794143e9cf))
* 🐛 no save icon on no active notes ([#121](https://github.com/jimmy-guzman/notras/issues/121)) ([093c799](https://github.com/jimmy-guzman/notras/commit/093c7998c01b64dd98741bbef20284c14fc5f789))
* 🐛 no tabs allows for dragging window ([#124](https://github.com/jimmy-guzman/notras/issues/124)) ([5067a07](https://github.com/jimmy-guzman/notras/commit/5067a07a2a9949d364d52ebc44680ccd8ca8c0c9))


### Refactoring

* 🔄 smoother typewriter experience ([#122](https://github.com/jimmy-guzman/notras/issues/122)) ([f10c1e9](https://github.com/jimmy-guzman/notras/commit/f10c1e9ec8a9576b2c8d97624f3823d9e7a874a8))

## [0.2.0](https://github.com/jimmy-guzman/notras/compare/v0.1.2...v0.2.0) (2026-08-26)


### ⚠ BREAKING CHANGES

* 💥 tags key is now "cmd+shift+y" instead of "cmd+shift+t"

### Features

* ✨ add syntax highlighting for Markdown frontmatter ([#110](https://github.com/jimmy-guzman/notras/issues/110)) ([2ae897d](https://github.com/jimmy-guzman/notras/commit/2ae897d26429115f86c63be9058a326f6745c64b))
* ✨ compact title bar ([#103](https://github.com/jimmy-guzman/notras/issues/103)) ([a2b1656](https://github.com/jimmy-guzman/notras/commit/a2b16561e6755fdac8630873bcccb4405038f131))
* ✨ make draggable tabs feel alive ([#111](https://github.com/jimmy-guzman/notras/issues/111)) ([c55baa4](https://github.com/jimmy-guzman/notras/commit/c55baa4d075e3dd607ef0fb810517868aed9ee72))
* ✨ tabs are live ([#106](https://github.com/jimmy-guzman/notras/issues/106)) ([efc3bc4](https://github.com/jimmy-guzman/notras/commit/efc3bc4d44ee4033e3439a713867aa6fadd72b6a))


### Bug Fixes

* 🐛 close nested list and code block gaps ([#105](https://github.com/jimmy-guzman/notras/issues/105)) ([1c276bb](https://github.com/jimmy-guzman/notras/commit/1c276bb2f07bba025457c5d45827dcb223dbea8c))
* 🐛 let the editor hold what markdown expresses ([#109](https://github.com/jimmy-guzman/notras/issues/109)) ([880b444](https://github.com/jimmy-guzman/notras/commit/880b4446ffe89f72daf1c8954382aa3756d413c5))
* 🐛 prevent elastic scrolling on window ([#108](https://github.com/jimmy-guzman/notras/issues/108)) ([45733ce](https://github.com/jimmy-guzman/notras/commit/45733ce03a18c1718fc8145ee5aff5a5a176c271))


### Refactoring

* 🔄 migrate to baseui's toast ([#107](https://github.com/jimmy-guzman/notras/issues/107)) ([ec543ea](https://github.com/jimmy-guzman/notras/commit/ec543ea093f458037e0e5d46849cc61f5b02223b))

## [0.1.2](https://github.com/jimmy-guzman/notras/compare/v0.1.1...v0.1.2) (2026-08-22)


### Bug Fixes

* **tauri:** 🐛 gate the reopen arm to macos ([#99](https://github.com/jimmy-guzman/notras/issues/99)) ([9c603a1](https://github.com/jimmy-guzman/notras/commit/9c603a1023c7cfa23322af2e75baecfcdbd7e21e))

## [0.1.1](https://github.com/jimmy-guzman/notras/compare/v0.1.0...v0.1.1) (2026-08-21)


### Features

* ✨ in-app updates ([#97](https://github.com/jimmy-guzman/notras/issues/97)) ([8ad6caa](https://github.com/jimmy-guzman/notras/commit/8ad6caa3ed9fce77fad26cc6126be8d82ee7d4d9))
