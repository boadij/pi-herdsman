# Changelog

## [0.63.1](https://github.com/boadij/pi-herdsman/compare/v0.63.0...v0.63.1) (2026-12-31)


### Other Changes

* **deps:** update dependency pi-bots to v0.19.0 ([#1481](https://github.com/boadij/pi-herdsman/issues/1481)) ([@renovate](https://github.com/renovate)[bot]) ([2230cff](https://github.com/boadij/pi-herdsman/commit/2230cff120c523f0e7520b252dab824529fa354c))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.22 ([#1482](https://github.com/boadij/pi-herdsman/issues/1482)) ([@renovate](https://github.com/renovate)[bot]) ([2c61c7e](https://github.com/boadij/pi-herdsman/commit/2c61c7eb1d6071ed976e22c94f67c761496cd716))
* **deps:** update peter-evans/create-pull-request action to v8.1.5 ([#1479](https://github.com/boadij/pi-herdsman/issues/1479)) ([@renovate](https://github.com/renovate)[bot]) ([fdd98a3](https://github.com/boadij/pi-herdsman/commit/fdd98a3f786e552d53a86519f2a0f05765886092))

## [0.63.0](https://github.com/boadij/pi-herdsman/compare/v0.62.0...v0.63.0) (2026-12-29)


### Features

* **agents:** expose configured and inherited execution preferences ([#1459](https://github.com/boadij/pi-herdsman/issues/1459)) ([@boadij](https://github.com/boadij)) ([37912dc](https://github.com/boadij/pi-herdsman/commit/37912dc76a58254038abee8b95a4404e0446e4ac))


### Fixes

* **ci:** diagnose merge candidate identity mismatches ([#1454](https://github.com/boadij/pi-herdsman/issues/1454)) ([@boadij](https://github.com/boadij)) ([b4d82ba](https://github.com/boadij/pi-herdsman/commit/b4d82ba030a4c604f041e2d725d5c0cde2f01e6a))
* **definitions:** show ignored Coordinator files during inspection ([#1457](https://github.com/boadij/pi-herdsman/issues/1457)) ([@boadij](https://github.com/boadij)) ([790dd1f](https://github.com/boadij/pi-herdsman/commit/790dd1f8d60a9143af9dbd483ec3aac35665de49))
* **lead:** wait for assignment authority during startup ([#1476](https://github.com/boadij/pi-herdsman/issues/1476)) ([@boadij](https://github.com/boadij)) ([e8265c8](https://github.com/boadij/pi-herdsman/commit/e8265c8b65f3cea421e907fc19c3a19d97d59520))
* **manager:** verify the selected Lead generation at the final stop boundary ([#1473](https://github.com/boadij/pi-herdsman/issues/1473)) ([@boadij](https://github.com/boadij)) ([b9cbf3e](https://github.com/boadij/pi-herdsman/commit/b9cbf3e8edc1a10b7469b60323240c9ed6743253)), refs [#1468](https://github.com/boadij/pi-herdsman/issues/1468)
* **ui:** align hierarchy navigation and supervision overviews ([#1462](https://github.com/boadij/pi-herdsman/issues/1462)) ([@boadij](https://github.com/boadij)) ([16a5123](https://github.com/boadij/pi-herdsman/commit/16a5123cb41d1c655d60f139d2795105a80c264e))
* **ui:** group supervision trees by verified workspace ([#1461](https://github.com/boadij/pi-herdsman/issues/1461)) ([@boadij](https://github.com/boadij)) ([b23db51](https://github.com/boadij/pi-herdsman/commit/b23db514c395bf5d94ae204c5f0d48ac3bfb3ef9))
* **ui:** show delegated work for blocked descendants ([#1456](https://github.com/boadij/pi-herdsman/issues/1456)) ([@boadij](https://github.com/boadij)) ([d7d8041](https://github.com/boadij/pi-herdsman/commit/d7d80419193d215ec4e01774d86a4541b862cdbd))


### Refactoring

* **agent:** rely on verified pending questions ([#1470](https://github.com/boadij/pi-herdsman/issues/1470)) ([@boadij](https://github.com/boadij)) ([8ccc876](https://github.com/boadij/pi-herdsman/commit/8ccc876b5099b704ebcccce6c68dfc331e673871)), refs [#1465](https://github.com/boadij/pi-herdsman/issues/1465)
* **agent:** share saved assignment evidence validation ([#1472](https://github.com/boadij/pi-herdsman/issues/1472)) ([@boadij](https://github.com/boadij)) ([80b805f](https://github.com/boadij/pi-herdsman/commit/80b805ff76a16d453c6a13b07f4bf15142370e67))
* **herdr:** distinguish Herdr TUI execution from Herdr Core ([#1460](https://github.com/boadij/pi-herdsman/issues/1460)) ([@boadij](https://github.com/boadij)) ([a3970b4](https://github.com/boadij/pi-herdsman/commit/a3970b486993ecac39db9adb0a9a35cbc6f4ef56))
* **manager:** share worktree removal preflight and integration checks ([#1471](https://github.com/boadij/pi-herdsman/issues/1471)) ([@boadij](https://github.com/boadij)) ([7fa4ad5](https://github.com/boadij/pi-herdsman/commit/7fa4ad582b0eea722efe56dc16426a547412e0b0))


### Documentation

* **container:** clarify PID namespace limits for shared homes ([#1458](https://github.com/boadij/pi-herdsman/issues/1458)) ([@boadij](https://github.com/boadij)) ([1265539](https://github.com/boadij/pi-herdsman/commit/1265539df45fac105cf507dd19ca575cba511279))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.21 ([#1455](https://github.com/boadij/pi-herdsman/issues/1455)) ([@renovate](https://github.com/renovate)[bot]) ([e682a50](https://github.com/boadij/pi-herdsman/commit/e682a50519ead06e55a9b748e7d9f9797bdabc75))
* **deps:** update npm non-major updates ([#1453](https://github.com/boadij/pi-herdsman/issues/1453)) ([@renovate](https://github.com/renovate)[bot]) ([5ffbf4b](https://github.com/boadij/pi-herdsman/commit/5ffbf4b3cec2bb90c3e1171ed0229e957bd7d413))
* **deps:** update rust docker tag to v1.101.0 ([#1477](https://github.com/boadij/pi-herdsman/issues/1477)) ([@renovate](https://github.com/renovate)[bot]) ([31a5c73](https://github.com/boadij/pi-herdsman/commit/31a5c73b3f51430661be9de101b18072e03446f0))

## [0.62.0](https://github.com/boadij/pi-herdsman/compare/v0.61.0...v0.62.0) (2026-12-28)


### Features

* **coordination:** allow compatible messaging across Herdsman builds ([#1448](https://github.com/boadij/pi-herdsman/issues/1448)) ([@boadij](https://github.com/boadij)) ([94fb534](https://github.com/boadij/pi-herdsman/commit/94fb53495441c3f704fa9e9e186a85c5293332ee))
* **designer:** choose browser access route ([#1447](https://github.com/boadij/pi-herdsman/issues/1447)) ([@boadij](https://github.com/boadij)) ([85f6262](https://github.com/boadij/pi-herdsman/commit/85f626283ebfeed55669fd893047fde6c618e12c))
* **designer:** edit execution definitions in a lineage matrix ([#1436](https://github.com/boadij/pi-herdsman/issues/1436)) ([@boadij](https://github.com/boadij)) ([d7bfd48](https://github.com/boadij/pi-herdsman/commit/d7bfd4870b5c7e562776fe2315456b5ff7864dd9))
* **peer:** connect independent Leads and Managers ([#1433](https://github.com/boadij/pi-herdsman/issues/1433)) ([@boadij](https://github.com/boadij)) ([0637b61](https://github.com/boadij/pi-herdsman/commit/0637b618f318b2a8c2d30d4ce81d706befb309bc))
* **session:** make automatic coordinator session names optional ([#1446](https://github.com/boadij/pi-herdsman/issues/1446)) ([@boadij](https://github.com/boadij)) ([ebd9b9b](https://github.com/boadij/pi-herdsman/commit/ebd9b9b8f138ad1bf8a98c36ce982aac540c31c2))


### Fixes

* **recovery:** finalize delivered nested Agent results after restart ([#1439](https://github.com/boadij/pi-herdsman/issues/1439)) ([@boadij](https://github.com/boadij)) ([4a970e4](https://github.com/boadij/pi-herdsman/commit/4a970e4ad846531be396f22e4a92c8091fde4a49))
* **runtime:** await Herdr registration during Coordinator admission ([#1443](https://github.com/boadij/pi-herdsman/issues/1443)) ([@boadij](https://github.com/boadij)) ([994dc2c](https://github.com/boadij/pi-herdsman/commit/994dc2c8320ed98b7591a8952af994fa885f73a1))
* **smoke:** preserve bounded failure diagnostics ([#1423](https://github.com/boadij/pi-herdsman/issues/1423)) ([@boadij](https://github.com/boadij)) ([dd4433a](https://github.com/boadij/pi-herdsman/commit/dd4433a9ac5a7431e6c155f45fe2aae6e296acfe))


### Refactoring

* **runtime:** consolidate result delivery and recovery decisions ([#1424](https://github.com/boadij/pi-herdsman/issues/1424)) ([@boadij](https://github.com/boadij)) ([b88369d](https://github.com/boadij/pi-herdsman/commit/b88369d66ce1a807278dce6f0a4de1610b7a049c))
* **runtime:** isolate directory and Git repository identity ([#1419](https://github.com/boadij/pi-herdsman/issues/1419)) ([@boadij](https://github.com/boadij)) ([ebdc80d](https://github.com/boadij/pi-herdsman/commit/ebdc80df137bf211655d927db2935eb7703fa493)), refs [#1295](https://github.com/boadij/pi-herdsman/issues/1295)
* **runtime:** isolate Pi session identity parsing ([#1417](https://github.com/boadij/pi-herdsman/issues/1417)) ([@boadij](https://github.com/boadij)) ([5ef5d5a](https://github.com/boadij/pi-herdsman/commit/5ef5d5a1c45469247851df0ab1a3a05a55a29056))
* **runtime:** select one admitted execution path for Agent launch ([#1421](https://github.com/boadij/pi-herdsman/issues/1421)) ([@boadij](https://github.com/boadij)) ([ea37128](https://github.com/boadij/pi-herdsman/commit/ea37128ce885c58f9a85faa002526480d6164bcb))
* **runtime:** separate definition editing and delegation cwd from layout ([#1420](https://github.com/boadij/pi-herdsman/issues/1420)) ([@boadij](https://github.com/boadij)) ([948e181](https://github.com/boadij/pi-herdsman/commit/948e181ecc63559cf2bb05f825dd4bfc6581b27b)), refs [#1295](https://github.com/boadij/pi-herdsman/issues/1295)


### Other Changes

* **deps:** bump hono from 4.13.16 to 4.13.28 ([#1431](https://github.com/boadij/pi-herdsman/issues/1431)) ([@dependabot](https://github.com/dependabot)[bot]) ([3d66a47](https://github.com/boadij/pi-herdsman/commit/3d66a47c814593539d26bb751dbedb1120f3b19b))
* **deps:** track Pi archive tags for Renovate updates ([#1427](https://github.com/boadij/pi-herdsman/issues/1427)) ([@boadij](https://github.com/boadij)) ([cf55347](https://github.com/boadij/pi-herdsman/commit/cf553472aa2c0b1328532503cf8148aaa4c6491e))
* **deps:** update dependency fzf to v0.77.0 ([#1444](https://github.com/boadij/pi-herdsman/issues/1444)) ([@renovate](https://github.com/renovate)[bot]) ([7882d45](https://github.com/boadij/pi-herdsman/commit/7882d45ad86264df34127dd2859029a708de5915))
* **deps:** update dependency pi-bots to v0.17.0 ([#1435](https://github.com/boadij/pi-herdsman/issues/1435)) ([@renovate](https://github.com/renovate)[bot]) ([3188eec](https://github.com/boadij/pi-herdsman/commit/3188eec67b894b578440c0db680c212609ec1bbc))
* **deps:** update dependency pi-bots to v0.18.0 ([#1451](https://github.com/boadij/pi-herdsman/issues/1451)) ([@renovate](https://github.com/renovate)[bot]) ([1de2c23](https://github.com/boadij/pi-herdsman/commit/1de2c236fe42ea2dcd56ceffdba31e692492a5e6))
* **deps:** update dependency typebox to v1.4.13 ([#1449](https://github.com/boadij/pi-herdsman/issues/1449)) ([@renovate](https://github.com/renovate)[bot]) ([cf90c4f](https://github.com/boadij/pi-herdsman/commit/cf90c4ff41ab0a1489a351ae4af4a94eaca3add6))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.15 ([#1425](https://github.com/boadij/pi-herdsman/issues/1425)) ([@renovate](https://github.com/renovate)[bot]) ([2104c52](https://github.com/boadij/pi-herdsman/commit/2104c529835cff7131c3d309648a936de70163e3))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.16 ([#1432](https://github.com/boadij/pi-herdsman/issues/1432)) ([@renovate](https://github.com/renovate)[bot]) ([338f2f1](https://github.com/boadij/pi-herdsman/commit/338f2f172aa28bdb29aa332a04994b724670c7a4))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.19 ([#1437](https://github.com/boadij/pi-herdsman/issues/1437)) ([@renovate](https://github.com/renovate)[bot]) ([b860d29](https://github.com/boadij/pi-herdsman/commit/b860d296a29f82a2c1567854f25e1264e0ee3194))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.20 ([#1450](https://github.com/boadij/pi-herdsman/issues/1450)) ([@renovate](https://github.com/renovate)[bot]) ([e1a0e25](https://github.com/boadij/pi-herdsman/commit/e1a0e257a371d897c33a440dbfa8f35064ce4274))
* **deps:** update npm non-major updates ([#1422](https://github.com/boadij/pi-herdsman/issues/1422)) ([@renovate](https://github.com/renovate)[bot]) ([f55362e](https://github.com/boadij/pi-herdsman/commit/f55362ea5fa1439cc2a9f6b514a1563f30dcb400))
* **deps:** update pi runtime and sdk to v1.11.0 ([#1426](https://github.com/boadij/pi-herdsman/issues/1426)) ([@renovate](https://github.com/renovate)[bot]) ([9f924f6](https://github.com/boadij/pi-herdsman/commit/9f924f6bb995e4fcfcaf2155bc57c37978d75875))
* **deps:** update pi runtime and sdk to v1.12.0 ([#1441](https://github.com/boadij/pi-herdsman/issues/1441)) ([@renovate](https://github.com/renovate)[bot]) ([8c84919](https://github.com/boadij/pi-herdsman/commit/8c84919212d13e457b61acc3c132d959dc3f1b63))

## [0.61.0](https://github.com/boadij/pi-herdsman/compare/v0.60.2...v0.61.0) (2026-12-21)


### Features

* **config:** support hierarchical shared definition overlays ([#1413](https://github.com/boadij/pi-herdsman/issues/1413)) ([@boadij](https://github.com/boadij)) ([3b25aaa](https://github.com/boadij/pi-herdsman/commit/3b25aaa1b71064d1a5c7474e9011bbf2e6494d21))
* **ui:** show shared setting origins in compact definition menus ([#1416](https://github.com/boadij/pi-herdsman/issues/1416)) ([@boadij](https://github.com/boadij)) ([37f3b2a](https://github.com/boadij/pi-herdsman/commit/37f3b2a2ab9232c9efe86f22f4fef62ce0f38d02))


### Fixes

* **smoke:** treat vanished procfs processes as gone during Core cleanup ([#1414](https://github.com/boadij/pi-herdsman/issues/1414)) ([@boadij](https://github.com/boadij)) ([5fe85bc](https://github.com/boadij/pi-herdsman/commit/5fe85bc5c8a84107197a966ad624796457ab24dd))

## [0.60.2](https://github.com/boadij/pi-herdsman/compare/v0.60.1...v0.60.2) (2026-12-21)


### Fixes

* **container:** support native local Herdsman builds across restarts ([#1410](https://github.com/boadij/pi-herdsman/issues/1410)) ([@boadij](https://github.com/boadij)) ([672fe0f](https://github.com/boadij/pi-herdsman/commit/672fe0ff12c2f6d99875da2cc6376d8ec982b371))


### Documentation

* introduce experimental Herdr Core and App support ([#1411](https://github.com/boadij/pi-herdsman/issues/1411)) ([@boadij](https://github.com/boadij)) ([ec7aaaf](https://github.com/boadij/pi-herdsman/commit/ec7aaaf58dda2a5ae5ea91cea4bdb3528d337d86))

## [0.60.1](https://github.com/boadij/pi-herdsman/compare/v0.60.0...v0.60.1) (2026-12-20)


### Fixes

* **container:** start trusted Core for remote App terminals ([#1407](https://github.com/boadij/pi-herdsman/issues/1407)) ([@boadij](https://github.com/boadij)) ([124bae8](https://github.com/boadij/pi-herdsman/commit/124bae8fcb32d43c8b19ad97d111879e0b104851))


### Other Changes

* **deps:** update dependency ubuntu to v26 ([#1408](https://github.com/boadij/pi-herdsman/issues/1408)) ([@renovate](https://github.com/renovate)[bot]) ([8cf30df](https://github.com/boadij/pi-herdsman/commit/8cf30dffb732262a336f4be379fba724178a1bce))

## [0.60.0](https://github.com/boadij/pi-herdsman/compare/v0.59.3...v0.60.0) (2026-12-20)


### Features

* **core:** integrate native Core with modular orchestration ([#1281](https://github.com/boadij/pi-herdsman/issues/1281)) ([@boadij](https://github.com/boadij)) ([d339eed](https://github.com/boadij/pi-herdsman/commit/d339eed0c5f7f38e21d805fc02a96684ad7ffb24))


### Fixes

* **smoke:** pin owned peer keys and verify SSH readiness ([#1387](https://github.com/boadij/pi-herdsman/issues/1387)) ([@boadij](https://github.com/boadij)) ([33bd730](https://github.com/boadij/pi-herdsman/commit/33bd73091bab53b45b1946e9c55fe0265c692f59))


### CI

* classify mailbox test support as test-only ([#1386](https://github.com/boadij/pi-herdsman/issues/1386)) ([@boadij](https://github.com/boadij)) ([5acb8c0](https://github.com/boadij/pi-herdsman/commit/5acb8c05993689bbc05f5317cb792a37997d3c24))


### Other Changes

* **deps:** update dependency pi-bots to v0.15.1 ([#1393](https://github.com/boadij/pi-herdsman/issues/1393)) ([@renovate](https://github.com/renovate)[bot]) ([7bb2196](https://github.com/boadij/pi-herdsman/commit/7bb2196d911f543eb3b7f49547dd24655e345b94))
* **deps:** update dependency pi-bots to v0.16.0 ([#1397](https://github.com/boadij/pi-herdsman/issues/1397)) ([@renovate](https://github.com/renovate)[bot]) ([6cde539](https://github.com/boadij/pi-herdsman/commit/6cde53979611d2b1962c5f55b578edb7407bd811))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.13 ([#1385](https://github.com/boadij/pi-herdsman/issues/1385)) ([@renovate](https://github.com/renovate)[bot]) ([a6b25a9](https://github.com/boadij/pi-herdsman/commit/a6b25a9890d24fdd7b9a0fc670687ec9ab68490b))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.14 ([#1394](https://github.com/boadij/pi-herdsman/issues/1394)) ([@renovate](https://github.com/renovate)[bot]) ([1722d7b](https://github.com/boadij/pi-herdsman/commit/1722d7bf4136b047f540fe5a2297c390181c4e43))
* **deps:** update rust crate libc to v0.2.192 ([#1403](https://github.com/boadij/pi-herdsman/issues/1403)) ([@renovate](https://github.com/renovate)[bot]) ([ad128bc](https://github.com/boadij/pi-herdsman/commit/ad128bca465348a1477890532293a8aa48b09df8))
* **deps:** update rust docker tag to v1.100.1 ([#1404](https://github.com/boadij/pi-herdsman/issues/1404)) ([@renovate](https://github.com/renovate)[bot]) ([104a4ba](https://github.com/boadij/pi-herdsman/commit/104a4ba70e0b0099fd8ac8985a085e677e3d3962))

## [0.59.3](https://github.com/boadij/pi-herdsman/compare/v0.59.2...v0.59.3) (2026-12-18)


### Fixes

* **runtime:** pass expected build to managed Agents without JSON argv ([#1373](https://github.com/boadij/pi-herdsman/issues/1373)) ([@boadij](https://github.com/boadij)) ([d996466](https://github.com/boadij/pi-herdsman/commit/d9964669cfba1480799db094852b1502df5bc89f))


### Documentation

* refine landing page and discovery metadata ([#1367](https://github.com/boadij/pi-herdsman/issues/1367)) ([@boadij](https://github.com/boadij)) ([9903376](https://github.com/boadij/pi-herdsman/commit/99033761090aaa5d2153688d07056ee21454fe21))


### Other Changes

* **deps:** update dependency github-cli to v2.108.0 ([#1370](https://github.com/boadij/pi-herdsman/issues/1370)) ([@renovate](https://github.com/renovate)[bot]) ([0b15c1d](https://github.com/boadij/pi-herdsman/commit/0b15c1da33b09097244eb8a9b53fd2f86f5cd222))
* **deps:** update dependency pi-bots to v0.15.0 ([#1371](https://github.com/boadij/pi-herdsman/issues/1371)) ([@renovate](https://github.com/renovate)[bot]) ([49a48f1](https://github.com/boadij/pi-herdsman/commit/49a48f13337f6f4ff7564ce3733e0cbf279677cc))
* **deps:** update dependency pi-web-access to v0.49.0 ([#1378](https://github.com/boadij/pi-herdsman/issues/1378)) ([@renovate](https://github.com/renovate)[bot]) ([ca0f367](https://github.com/boadij/pi-herdsman/commit/ca0f36756e791f6d58c55ac5f95580798f9190d1))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.10 ([#1369](https://github.com/boadij/pi-herdsman/issues/1369)) ([@renovate](https://github.com/renovate)[bot]) ([dfeced2](https://github.com/boadij/pi-herdsman/commit/dfeced217d270f9c489e3c8d98476f87010cb389))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.11 ([#1374](https://github.com/boadij/pi-herdsman/issues/1374)) ([@renovate](https://github.com/renovate)[bot]) ([208e2d6](https://github.com/boadij/pi-herdsman/commit/208e2d670888f550272cc2a75ea143ffd5a99acc))
* **deps:** update node.js to v26.15.1 ([#1375](https://github.com/boadij/pi-herdsman/issues/1375)) ([@renovate](https://github.com/renovate)[bot]) ([3bdb380](https://github.com/boadij/pi-herdsman/commit/3bdb380cab890fcc14f4e6b39ae93989f2cf1d3c))
* **deps:** update npm non-major updates ([#1377](https://github.com/boadij/pi-herdsman/issues/1377)) ([@renovate](https://github.com/renovate)[bot]) ([a29820b](https://github.com/boadij/pi-herdsman/commit/a29820b546faae24e79018a620a7aa0875a57915))

## [0.59.2](https://github.com/boadij/pi-herdsman/compare/v0.59.1...v0.59.2) (2026-12-15)


### Documentation

* redesign the documentation architecture ([#1364](https://github.com/boadij/pi-herdsman/issues/1364)) ([@boadij](https://github.com/boadij)) ([ca1adc2](https://github.com/boadij/pi-herdsman/commit/ca1adc221745b746f25279782868188359c30042))


### Tests

* purge low-signal tests and unnecessary waits ([#1361](https://github.com/boadij/pi-herdsman/issues/1361)) ([@boadij](https://github.com/boadij)) ([8abd447](https://github.com/boadij/pi-herdsman/commit/8abd4475011cd9e9452a3c0017206b767b900ed4))


### Other Changes

* **deps:** update dependency fzf to v0.76.0 ([#1354](https://github.com/boadij/pi-herdsman/issues/1354)) ([@renovate](https://github.com/renovate)[bot]) ([6380197](https://github.com/boadij/pi-herdsman/commit/6380197867134d24efaa15aa70a143824a981c4b))
* **deps:** update dependency pi-bots to v0.13.0 ([#1360](https://github.com/boadij/pi-herdsman/issues/1360)) ([@renovate](https://github.com/renovate)[bot]) ([7cfc0c8](https://github.com/boadij/pi-herdsman/commit/7cfc0c8dc4d6d9a2c877566fdc8e0d8ce5305579))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.8 ([#1353](https://github.com/boadij/pi-herdsman/issues/1353)) ([@renovate](https://github.com/renovate)[bot]) ([606648f](https://github.com/boadij/pi-herdsman/commit/606648f7889924772017144b005adc0cb9d9a3d7))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.9 ([#1362](https://github.com/boadij/pi-herdsman/issues/1362)) ([@renovate](https://github.com/renovate)[bot]) ([2ef885f](https://github.com/boadij/pi-herdsman/commit/2ef885f64350339874bddc87c9d98bc39d328df1))
* **deps:** update npm non-major updates ([#1355](https://github.com/boadij/pi-herdsman/issues/1355)) ([@renovate](https://github.com/renovate)[bot]) ([c140ff9](https://github.com/boadij/pi-herdsman/commit/c140ff9cd0a75c969bc31e96dcaa26812f847770))
* **deps:** update peter-evans/create-pull-request action to v8.1.4 ([#1357](https://github.com/boadij/pi-herdsman/issues/1357)) ([@renovate](https://github.com/renovate)[bot]) ([2974a1e](https://github.com/boadij/pi-herdsman/commit/2974a1eaeaf24d9a9e19971b7a9150493336134b))
* **deps:** update tailscale/tailscale docker tag to v1.106.6 ([#1363](https://github.com/boadij/pi-herdsman/issues/1363)) ([@renovate](https://github.com/renovate)[bot]) ([428d92c](https://github.com/boadij/pi-herdsman/commit/428d92cbcc2f88e3f97abf1185c132ea9145a880))
* expand package discovery metadata ([#1365](https://github.com/boadij/pi-herdsman/issues/1365)) ([@boadij](https://github.com/boadij)) ([01253a2](https://github.com/boadij/pi-herdsman/commit/01253a2ae228f777a96fd957ad672d92415a8673))

## [0.59.1](https://github.com/boadij/pi-herdsman/compare/v0.59.0...v0.59.1) (2026-12-14)


### Other Changes

* **deps:** update dependency pi-bots to v0.10.0 ([#1350](https://github.com/boadij/pi-herdsman/issues/1350)) ([1bbae13](https://github.com/boadij/pi-herdsman/commit/1bbae13b4eb810867965dba1063d6368e3e7c6f3))
* **deps:** update dependency pi-bots to v0.11.0 ([#1352](https://github.com/boadij/pi-herdsman/issues/1352)) ([67d04dd](https://github.com/boadij/pi-herdsman/commit/67d04dda45ea2247fab738b012eca9d707c361c9))
* **deps:** update dependency pi-bots to v0.9.0 ([#1347](https://github.com/boadij/pi-herdsman/issues/1347)) ([175c0a5](https://github.com/boadij/pi-herdsman/commit/175c0a56507387e91faf7b608188f7299abd960c))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.7 ([#1349](https://github.com/boadij/pi-herdsman/issues/1349)) ([04b9469](https://github.com/boadij/pi-herdsman/commit/04b9469fad3fe4552cbce7dc18aba5371d413aac))
* **deps:** update tailscale/tailscale docker tag to v1.106.5 ([#1346](https://github.com/boadij/pi-herdsman/issues/1346)) ([787ba62](https://github.com/boadij/pi-herdsman/commit/787ba62da2c9412b45c391f1514976f7f5b2e4e7))

## [0.59.0](https://github.com/boadij/pi-herdsman/compare/v0.58.7...v0.59.0) (2026-12-11)


### Features

* **config:** support worktree-safe private repository orchestration preferences ([#1344](https://github.com/boadij/pi-herdsman/issues/1344)) ([452ebf2](https://github.com/boadij/pi-herdsman/commit/452ebf291f62e096443cf6331d41a2e228c0c011))
* **manager:** add Git capabilities and simplify checkout mutation safety ([#1340](https://github.com/boadij/pi-herdsman/issues/1340)) ([f724976](https://github.com/boadij/pi-herdsman/commit/f72497619452b4f9e51d86d911f02b2f572125f3))
* **manager:** support Git branch creation, fast-forward merges and push ([#1342](https://github.com/boadij/pi-herdsman/issues/1342)) ([2d41fda](https://github.com/boadij/pi-herdsman/commit/2d41fdaa3c49fc96566f6372f4ccd2c06ac33015))


### Other Changes

* **deps:** update pi runtime and sdk to v1.10.0 ([#1345](https://github.com/boadij/pi-herdsman/issues/1345)) ([4481ea4](https://github.com/boadij/pi-herdsman/commit/4481ea48f920ac453385f552c9ec09ff3a73f5d6))

## [0.58.7](https://github.com/boadij/pi-herdsman/compare/v0.58.6...v0.58.7) (2026-12-11)


### Fixes

* **chief:** preserve native model identity ([#1334](https://github.com/boadij/pi-herdsman/issues/1334)) ([6d44efa](https://github.com/boadij/pi-herdsman/commit/6d44efa145cb84bf13dbb22c912ba0549b87944b))
* **lead:** preserve supervisor messaging across tool reconciliation ([#1336](https://github.com/boadij/pi-herdsman/issues/1336)) ([3c42aab](https://github.com/boadij/pi-herdsman/commit/3c42aab4a1d15064f220c2ef00888e22d50ec06f))


### Other Changes

* **deps:** update dependency @types/node to v22.20.8 ([#1328](https://github.com/boadij/pi-herdsman/issues/1328)) ([b737c1a](https://github.com/boadij/pi-herdsman/commit/b737c1a880b998ea90799395c263bc27f826a912))
* **deps:** update dependency github-cli to v2.107.0 ([#1333](https://github.com/boadij/pi-herdsman/issues/1333)) ([80aa362](https://github.com/boadij/pi-herdsman/commit/80aa3622a365fe25c8a15494c7dfc7f34598fbb5))
* **deps:** update dependency pi-bots to v0.8.0 ([#1335](https://github.com/boadij/pi-herdsman/issues/1335)) ([c2da4aa](https://github.com/boadij/pi-herdsman/commit/c2da4aa825c5544bac2d119df89d1fe8f9245bd2))
* **deps:** update dependency typebox to v1.4.9 ([#1331](https://github.com/boadij/pi-herdsman/issues/1331)) ([8cab414](https://github.com/boadij/pi-herdsman/commit/8cab41438c2688b2db0925cd812f886f29a762ee))
* **deps:** update pi runtime and sdk to v1.9.1 ([48259a2](https://github.com/boadij/pi-herdsman/commit/48259a27dbe9238f34dbabe6810ff6b9f0cf2d04))
* **deps:** update pi runtime and sdk to v1.9.1 ([#1332](https://github.com/boadij/pi-herdsman/issues/1332)) ([24c66ad](https://github.com/boadij/pi-herdsman/commit/24c66adc84b87dca7f07bf725710702b2f89a7ce))

## [0.58.6](https://github.com/boadij/pi-herdsman/compare/v0.58.5...v0.58.6) (2026-12-09)


### Fixes

* **chief:** preserve native Codemode tool and skill discovery without exposing project-specific instructions ([115dc9d](https://github.com/boadij/pi-herdsman/commit/115dc9d2ddf2fb65f50edeb356efd42f035e6d39))


### Other Changes

* **deps:** update dependency pi-bots to v0.7.0 ([#1323](https://github.com/boadij/pi-herdsman/issues/1323)) ([2ac5945](https://github.com/boadij/pi-herdsman/commit/2ac594583019d72c4aa97deb812c664e8f848a92))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.6 ([#1321](https://github.com/boadij/pi-herdsman/issues/1321)) ([a56c97c](https://github.com/boadij/pi-herdsman/commit/a56c97cdd3e32d185be1f46e28ca70f6d8c5bf0a))
* **deps:** update node.js to v26.15.0 ([#1324](https://github.com/boadij/pi-herdsman/issues/1324)) ([9e01bd5](https://github.com/boadij/pi-herdsman/commit/9e01bd5b107fffa5aac19ae5abf305a07dffe66e))
* **deps:** update Pi runtime and SDK to v1.9.0 ([115dc9d](https://github.com/boadij/pi-herdsman/commit/115dc9d2ddf2fb65f50edeb356efd42f035e6d39))

## [0.58.5](https://github.com/boadij/pi-herdsman/compare/v0.58.4...v0.58.5) (2026-12-08)


### Fixes

* **deps:** unify vendored GitHub skill snapshot policies ([#1307](https://github.com/boadij/pi-herdsman/issues/1307)) ([1769dff](https://github.com/boadij/pi-herdsman/commit/1769dff0d73b172990cb1a1020efe540eebf2ca3))
* **herdr:** tolerate transient shell settlement evidence ([#1317](https://github.com/boadij/pi-herdsman/issues/1317)) ([e933705](https://github.com/boadij/pi-herdsman/commit/e93370580b624b6505623fbe410c88a1e47f2ba5))
* **manager:** support validated Pi root symlinks ([#1318](https://github.com/boadij/pi-herdsman/issues/1318)) ([d928c17](https://github.com/boadij/pi-herdsman/commit/d928c173593842960da3ee32728720b77f86b2af))


### Performance

* **ci:** validate affected contracts instead of unrelated work ([#1310](https://github.com/boadij/pi-herdsman/issues/1310)) ([e16f9cc](https://github.com/boadij/pi-herdsman/commit/e16f9cccba208265d21e5c720636d04ebc1f9c51))
* **docker:** reuse independently versioned image layers ([#1316](https://github.com/boadij/pi-herdsman/issues/1316)) ([ea8c732](https://github.com/boadij/pi-herdsman/commit/ea8c732f17fa7fa6dc9999d92d0575c40f398aee))


### Other Changes

* **deps:** update vendored GitHub skills ([#1309](https://github.com/boadij/pi-herdsman/issues/1309)) ([018bdce](https://github.com/boadij/pi-herdsman/commit/018bdced0d917c7f502294fb008cfc62935ee642))

## [0.58.4](https://github.com/boadij/pi-herdsman/compare/v0.58.3...v0.58.4) (2026-12-07)


### Fixes

* **lock:** retire stale lock owners in place ([#1299](https://github.com/boadij/pi-herdsman/issues/1299)) ([b1923a1](https://github.com/boadij/pi-herdsman/commit/b1923a10cc85e642cc179bbf019b06e70262cb11))
* **lock:** treat owner retirement during stale re-verification as contention ([#1300](https://github.com/boadij/pi-herdsman/issues/1300)) ([94edcb7](https://github.com/boadij/pi-herdsman/commit/94edcb73ed974c25238e023cd57de062a6df7ea2))
* **mailbox:** fsync mailbox records and their directory before acknowledging ([#1302](https://github.com/boadij/pi-herdsman/issues/1302)) ([88eafb9](https://github.com/boadij/pi-herdsman/commit/88eafb918ae3c24323d899f3cfc9015a2117a31c))


### Documentation

* recognize runtime reliability contributions ([#1303](https://github.com/boadij/pi-herdsman/issues/1303)) ([33343a3](https://github.com/boadij/pi-herdsman/commit/33343a3a6602829db42441dbfe2c61bdba7b0741))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.4 ([#1292](https://github.com/boadij/pi-herdsman/issues/1292)) ([24da015](https://github.com/boadij/pi-herdsman/commit/24da015c830954aef23e95a08361987716104fce))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.5 ([#1304](https://github.com/boadij/pi-herdsman/issues/1304)) ([63a667e](https://github.com/boadij/pi-herdsman/commit/63a667e87230eb719bda208e5decdd7cd966ac94))
* **deps:** update npm non-major updates ([#1305](https://github.com/boadij/pi-herdsman/issues/1305)) ([3c6174e](https://github.com/boadij/pi-herdsman/commit/3c6174ec2570362e6899d9e19a7c36eba9b3248b))

## [0.58.3](https://github.com/boadij/pi-herdsman/compare/v0.58.2...v0.58.3) (2026-12-05)


### Other Changes

* **deps:** track runtime and bundled extension updates ([#1287](https://github.com/boadij/pi-herdsman/issues/1287)) ([2e8562e](https://github.com/boadij/pi-herdsman/commit/2e8562e15c055ea55b6ccb2e4b9097dbdaaa5231))
* **deps:** update dependency pi-bots to v0.6.1 ([#1289](https://github.com/boadij/pi-herdsman/issues/1289)) ([8a6bec6](https://github.com/boadij/pi-herdsman/commit/8a6bec6234181ef56e890df474e2f23eba8aae55))
* **deps:** update dependency pi-web-access to v0.48.0 ([#1290](https://github.com/boadij/pi-herdsman/issues/1290)) ([0ee6c0d](https://github.com/boadij/pi-herdsman/commit/0ee6c0d313a04bc185da3f2c02e9a4cc06d4018e))

## [0.58.2](https://github.com/boadij/pi-herdsman/compare/v0.58.1...v0.58.2) (2026-12-04)


### Fixes

* **ci:** publish native container builds and reconcile release artifacts ([#1277](https://github.com/boadij/pi-herdsman/issues/1277)) ([aef2cf8](https://github.com/boadij/pi-herdsman/commit/aef2cf8875ab1479c81c4ad05ec3dac79ea6dbe0)), closes [#1275](https://github.com/boadij/pi-herdsman/issues/1275) [#548](https://github.com/boadij/pi-herdsman/issues/548)
* **ci:** retire redundant Windows test-worker snapshots ([#1280](https://github.com/boadij/pi-herdsman/issues/1280)) ([06c0be0](https://github.com/boadij/pi-herdsman/commit/06c0be0299e370bfc82ca12ba49d0bc3507fb8db))
* **runtime:** reject incompatible managed launches and clarify Coordinator admission ([#1276](https://github.com/boadij/pi-herdsman/issues/1276)) ([1ac453b](https://github.com/boadij/pi-herdsman/commit/1ac453b00e861e2e378486a27efa851c63f88350))


### Other Changes

* **deps:** update dependency typebox to v1.4.8 ([#1278](https://github.com/boadij/pi-herdsman/issues/1278)) ([ee7c2e8](https://github.com/boadij/pi-herdsman/commit/ee7c2e85b619189ffa61e87b8b056f16249b4df1))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.3 ([#1273](https://github.com/boadij/pi-herdsman/issues/1273)) ([83ac7a8](https://github.com/boadij/pi-herdsman/commit/83ac7a89379a3ef9e7b76a2fb090b9f39b0d2a40))

## [0.58.1](https://github.com/boadij/pi-herdsman/compare/v0.58.0...v0.58.1) (2026-12-04)


### Fixes

* **chief:** make Coordinator definition schemas portable ([#1269](https://github.com/boadij/pi-herdsman/issues/1269)) ([c652919](https://github.com/boadij/pi-herdsman/commit/c652919fe7f91cf3bd105fe7b01d0e071b8c413f))


### Documentation

* refresh community contributor acknowledgments ([#1272](https://github.com/boadij/pi-herdsman/issues/1272)) ([916cc22](https://github.com/boadij/pi-herdsman/commit/916cc22a3382ec3c722e021fe90cfc400f5819f0))


### Other Changes

* **deps:** update tailscale/tailscale docker tag to v1.106.4 ([#1271](https://github.com/boadij/pi-herdsman/issues/1271)) ([8efcb30](https://github.com/boadij/pi-herdsman/commit/8efcb3080ecbf6347c031445ed05f8d673cafaad))

## [0.58.0](https://github.com/boadij/pi-herdsman/compare/v0.57.0...v0.58.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* **recovery:** activityPhase is no longer persisted or read. Installations with affected records should handle only that obsolete key offline: stop affected writers across profiles and sockets, preserve verified backups, and remove only activityPhase. Do not remove or bulk-strip pendingInterrupt or its request. Preserve unresolved/ambiguous accepted intent and resolve it using a compatible build and authorized controls. Validate remaining records against the target schema and verify the intended loaded build with /herdsman-version before resuming affected writers. No automatic migration or live data change is included.
* **manager:** Manager authority now uses `<canonical OS account home>/.pi/agent/pi-herdsman/account/manager-authority-v1` instead of `<canonical OS account home>/.pi-herdsman/manager-authority-v1`. Use the actual OS account home, not shell `HOME`. The runtime neither checks nor imports historical authority; a verifiably absent source needs no transfer, but skipping migration of retained authority can abandon unresolved launches. Before starting Managers on the new build, run `/skill:herdsman-upgrade` and request Manager authority migration if you have retained authority. Stop or safely pause affected Chief and Manager writers and outstanding launch execution across local profiles and Herdr sockets, and prevent older builds from relaunching; idle sessions that cannot write need not close. Resolve competing writers before transfer. Inspect source, destination, and their ancestors without following redirects; require real directories, account ownership and no group or other write bits on POSIX, and a verified absent destination. Create missing target parents privately. Prefer a verified backup outside both namespaces preserving inventory, bytes, metadata, and literal symlink targets; if impractical, keep the original recoverable by other means. Rename the whole subtree on the same filesystem when possible; otherwise copy to inactive staging, verify the copy, publish it to the absent destination, and verify it before retiring the source. Never overwrite, nest, or automatically merge stores. Preserve repository keys, launch origins, profile identities, lock evidence, and unresolved `.unsettled` records unchanged; leave profile-local session history and recovery references in place. If both stores exist, a transfer was interrupted, or verification or retirement is uncertain, stop, preserve the available copies, and reconcile the evidence before continuing. Verify destination contents and path integrity and confirm source retirement after a completed transfer; remove the old parent only if empty and desired. Verify the intended build is actually loaded in each participating profile before resuming exact sessions through the usual recovery and launch reconciliation checks. Mixed-version operation is unsupported; assess downgrades against the older target’s contract and perform any required reverse transfer offline with writers stopped and evidence verified.
* **agent:** Managed `resume_agent` now resolves omitted model and thinking settings independently from the immediate controller, as fresh delegation does, rather than restoring the saved Agent's execution settings. Set explicit Agent definition values to retain fixed preferences; the saved conversation, identity and Coordinator recovery semantics are unchanged.
* **container:** Custom Docker builds can no longer select the bundled pi-web-access version using `PI_WEB_ACCESS_VERSION`. Remove that build argument and, if a different bundled version is required, update the pinned optional-package inventory in `docker/bundled-extensions.cjs`. Existing Pi homes are preserved and are not automatically seeded; manage their installed packages through Pi.
* **upgrade:** Changed or unknown Herdsman builds now prompt eligible interactive users to inspect migration requirements with `/skill:herdsman-upgrade`. As refined by #1231, #1258 and #1260, bare invocation performs a read-only installation assessment; an explicit upgrade, migration or repair request authorizes ordinary scoped maintenance without separate plan approval. Compare affected settings, definitions, persistent state and workflows with the target build; preserve customization identity, scope, trust, unrelated configuration and recoverable data. Respect actual writer safety and authority constraints; no migration is performed automatically at startup.
* **runtime:** Eligible ordinary Coordinator sessions can now switch directly between Lead, Manager and Chief using destination commands (`/lead`, `/manager`, `/chief`) without an intermediate leave command or Pi restart. Review custom workflows that assume a role must be left before another is entered; existing placement, lease, profile and authority constraints still apply, and Managed Leads cannot switch roles. No persisted-data or configuration migration is required.

### Features

* **agent:** unify model and thinking inheritance on resume ([#1228](https://github.com/boadij/pi-herdsman/issues/1228)) ([78793cc](https://github.com/boadij/pi-herdsman/commit/78793cc63e2881e28d7510585f8496ecec52eb71)), closes [#1219](https://github.com/boadij/pi-herdsman/issues/1219)
* **chief:** allow preapproved Git initialization and separate Chief settings ([#1222](https://github.com/boadij/pi-herdsman/issues/1222)) ([c98bcdb](https://github.com/boadij/pi-herdsman/commit/c98bcdb7e894c71b61730c7c522c4740f88db09b))
* **container:** bundle and recommend pi-file and pi-bots ([#1221](https://github.com/boadij/pi-herdsman/issues/1221)) ([d92e2e7](https://github.com/boadij/pi-herdsman/commit/d92e2e70ce7d8cb75cee972bc3a9bdb281706b06)), closes [#1220](https://github.com/boadij/pi-herdsman/issues/1220)
* **container:** manage preinstalled CLI versions with mise and Renovate ([#1225](https://github.com/boadij/pi-herdsman/issues/1225)) ([ce09870](https://github.com/boadij/pi-herdsman/commit/ce09870259f7374a4970c8adac31cf48cb34aee9))
* **runtime:** allow direct switching between eligible Coordinator roles ([#1205](https://github.com/boadij/pi-herdsman/issues/1205)) ([b75145b](https://github.com/boadij/pi-herdsman/commit/b75145b74ce6da1e088ee35416a4d96e319661d1)), closes [#1199](https://github.com/boadij/pi-herdsman/issues/1199)
* **upgrade:** assess build changes automatically on skill invocation ([#1231](https://github.com/boadij/pi-herdsman/issues/1231)) ([b375bc8](https://github.com/boadij/pi-herdsman/commit/b375bc87ff47f4a77e606d1b23a8ba4494ad0db5))
* **upgrade:** notify on build changes and support agent-assisted migration ([#1213](https://github.com/boadij/pi-herdsman/issues/1213)) ([d7a4b87](https://github.com/boadij/pi-herdsman/commit/d7a4b8798c3b6c1022e8fca84fc86051cc273e4a)), closes [#1204](https://github.com/boadij/pi-herdsman/issues/1204)


### Fixes

* **coordination:** clarify Lead relationships and staff addressing ([#1238](https://github.com/boadij/pi-herdsman/issues/1238)) ([0b7705c](https://github.com/boadij/pi-herdsman/commit/0b7705ccb87814eae30644d12ff7dfe3b57a0384))
* **herdr:** tolerate transient Coordinator shell readiness ([#1254](https://github.com/boadij/pi-herdsman/issues/1254)) ([c667449](https://github.com/boadij/pi-herdsman/commit/c66744933405685eea3bb02f02496db518a0b3a2))
* **manager:** consolidate account-wide authority storage ([#1253](https://github.com/boadij/pi-herdsman/issues/1253)) ([02299e0](https://github.com/boadij/pi-herdsman/commit/02299e0b15138abf64e58af505670ef9dddf8dba)), closes [#1229](https://github.com/boadij/pi-herdsman/issues/1229)
* **manager:** remove legacy authority detection ([#1262](https://github.com/boadij/pi-herdsman/issues/1262)) ([41326c1](https://github.com/boadij/pi-herdsman/commit/41326c15bb54e63091e887856f744bfd09867ef4))
* **peer:** preserve status responses during acceptance replay ([#1239](https://github.com/boadij/pi-herdsman/issues/1239)) ([13dd8bc](https://github.com/boadij/pi-herdsman/commit/13dd8bc9512c72921a64c017c3881fb849cd0e36))
* **peer:** preserve UTF-8 across transport chunks ([#1240](https://github.com/boadij/pi-herdsman/issues/1240)) ([0a55c43](https://github.com/boadij/pi-herdsman/commit/0a55c431ed9ecbbacee5c38284d80b86df3b51ab))
* **recovery:** converge stalled Agent detection and failed interruption ([#1227](https://github.com/boadij/pi-herdsman/issues/1227)) ([7cc0516](https://github.com/boadij/pi-herdsman/commit/7cc0516ce9336bf7de202fba8e331581c2839ab4))
* **recovery:** detect stalled assistant responses and reconcile owner attention ([#1247](https://github.com/boadij/pi-herdsman/issues/1247)) ([d53fe13](https://github.com/boadij/pi-herdsman/commit/d53fe135d148e070b7811a634c6091f279604896)), closes [#1224](https://github.com/boadij/pi-herdsman/issues/1224)
* **release:** streamline nested release orchestration ([#1197](https://github.com/boadij/pi-herdsman/issues/1197)) ([c1cfb2c](https://github.com/boadij/pi-herdsman/commit/c1cfb2c249e29ca788962c25de0923d73ac7934e))
* **runtime:** reconcile Coordinator startup across restarts and upgrades ([#1214](https://github.com/boadij/pi-herdsman/issues/1214)) ([892b7fa](https://github.com/boadij/pi-herdsman/commit/892b7fa047a6f02929ba0e72c671fab34309bdbd))
* **runtime:** scope Coordinator launch intent to Pi invocation ([#1265](https://github.com/boadij/pi-herdsman/issues/1265)) ([01ca361](https://github.com/boadij/pi-herdsman/commit/01ca361597b8c44d145a21247504a1e0936430fd)), closes [#1263](https://github.com/boadij/pi-herdsman/issues/1263)
* **runtime:** unify verified Coordinator startup and recovery ([#1212](https://github.com/boadij/pi-herdsman/issues/1212)) ([26b60a9](https://github.com/boadij/pi-herdsman/commit/26b60a97b86b188cb7a96ef7cc16225a1c974193))
* **upgrade:** make agent-assisted migration intent-driven ([#1258](https://github.com/boadij/pi-herdsman/issues/1258)) ([334c4b6](https://github.com/boadij/pi-herdsman/commit/334c4b6d158abde653dc952749c7d47154e84083))
* **upgrade:** proactively discover installation migration requirements ([#1260](https://github.com/boadij/pi-herdsman/issues/1260)) ([9c0cc1a](https://github.com/boadij/pi-herdsman/commit/9c0cc1a09d98ffc7bb29eac22e3a16f65937b596))


### Performance

* **coordination:** eliminate redundant idle inbox verification ([#1207](https://github.com/boadij/pi-herdsman/issues/1207)) ([a6666a1](https://github.com/boadij/pi-herdsman/commit/a6666a18b149a321374ebe6137532534d3640931)), closes [#714](https://github.com/boadij/pi-herdsman/issues/714)
* **manager:** use bounded session checkout provenance ([#1203](https://github.com/boadij/pi-herdsman/issues/1203)) ([b27f566](https://github.com/boadij/pi-herdsman/commit/b27f566a2f45d69e735cbef028548eb063f59f7b)), closes [#1200](https://github.com/boadij/pi-herdsman/issues/1200)
* **peer:** reconcile only outstanding federation obligations ([#1206](https://github.com/boadij/pi-herdsman/issues/1206)) ([6cc0e55](https://github.com/boadij/pi-herdsman/commit/6cc0e55c18593541b9786e1d79e36d90ac045980)), closes [#1202](https://github.com/boadij/pi-herdsman/issues/1202)
* **runtime:** consolidate purpose-specific Agent observations ([#1208](https://github.com/boadij/pi-herdsman/issues/1208)) ([fe21d33](https://github.com/boadij/pi-herdsman/commit/fe21d332d624d1995cfa0a76556b25bd8dd8d53f)), closes [#1201](https://github.com/boadij/pi-herdsman/issues/1201)


### Refactoring

* **git:** consolidate worktree inventory observation ([#1243](https://github.com/boadij/pi-herdsman/issues/1243)) ([f341c32](https://github.com/boadij/pi-herdsman/commit/f341c325266bc60925b358b7c381b2ac1b3e9a92))
* **recovery:** remove unnecessary recovery machinery ([#1264](https://github.com/boadij/pi-herdsman/issues/1264)) ([eb2675b](https://github.com/boadij/pi-herdsman/commit/eb2675bf6ab475c2a99be2919fda8335f8de8981))
* **storage:** remove obsolete result reservation writer ([#1242](https://github.com/boadij/pi-herdsman/issues/1242)) ([8e569af](https://github.com/boadij/pi-herdsman/commit/8e569afe4ecba54180c13785be06a556434282e7))
* **supervision:** reuse durable assignment publication ([#1241](https://github.com/boadij/pi-herdsman/issues/1241)) ([3b0bb18](https://github.com/boadij/pi-herdsman/commit/3b0bb18873476a5bf74d8b1a67a0da86616358de))


### Documentation

* establish forward-only runtime and agent-assisted migration ([#1259](https://github.com/boadij/pi-herdsman/issues/1259)) ([f9177bb](https://github.com/boadij/pi-herdsman/commit/f9177bb29795de68a0286d1d8e8c955c1246a7fb))


### Other Changes

* **deps:** update dependency github-cli to v2.106.1 ([#1266](https://github.com/boadij/pi-herdsman/issues/1266)) ([cb35d19](https://github.com/boadij/pi-herdsman/commit/cb35d1980a0ee52a192d47b85e42ffadef0bd8ba))
* **deps:** update dependency ubuntu to v26 ([#1226](https://github.com/boadij/pi-herdsman/issues/1226)) ([70149d2](https://github.com/boadij/pi-herdsman/commit/70149d239ee7d6442b15192fa793e7fc3e948177))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.16 ([#1210](https://github.com/boadij/pi-herdsman/issues/1210)) ([d4c5015](https://github.com/boadij/pi-herdsman/commit/d4c5015b11fb5a8bee8d53c9935115e1ce4fa646))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.0 ([#1215](https://github.com/boadij/pi-herdsman/issues/1215)) ([41acec5](https://github.com/boadij/pi-herdsman/commit/41acec5196de809f27216f9ca97b226e3dda92f5))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.1 ([#1232](https://github.com/boadij/pi-herdsman/issues/1232)) ([8309ec1](https://github.com/boadij/pi-herdsman/commit/8309ec1a0a2c3ea5c5a2fed92ec79cf904803bca))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.12.2 ([#1249](https://github.com/boadij/pi-herdsman/issues/1249)) ([23f0579](https://github.com/boadij/pi-herdsman/commit/23f057954e89559d34464016659e68cb8d28534b))
* **deps:** update node.js to v26.14.0 ([#1216](https://github.com/boadij/pi-herdsman/issues/1216)) ([b3c9df2](https://github.com/boadij/pi-herdsman/commit/b3c9df2c89d098174d1c2202f30835742230981b))
* **deps:** update npm non-major updates ([#1211](https://github.com/boadij/pi-herdsman/issues/1211)) ([c1bccae](https://github.com/boadij/pi-herdsman/commit/c1bccaee56e0a2cc46e03384c261b4f9e353cbd1))
* **deps:** update tailscale/tailscale docker tag to v1.106.3 ([#1248](https://github.com/boadij/pi-herdsman/issues/1248)) ([5811562](https://github.com/boadij/pi-herdsman/commit/5811562862701e6e6c048f95446b1e3e8be29baa))
* **runtime:** adopt Pi 1.8.0 ([#1261](https://github.com/boadij/pi-herdsman/issues/1261)) ([5622754](https://github.com/boadij/pi-herdsman/commit/5622754c7b5e9d825ec20e141c4abe4f2a6732b7))

## [0.57.0](https://github.com/boadij/pi-herdsman/compare/v0.56.0...v0.57.0) (2026-11-29)


### Features

* **chief:** provide ambient environment awareness ([#1194](https://github.com/boadij/pi-herdsman/issues/1194)) ([374d4d7](https://github.com/boadij/pi-herdsman/commit/374d4d735e72726f7f4f42ab10a4069d095fc3d0))
* **chief:** unify repository, workspace and Coordinator lifecycles ([#1196](https://github.com/boadij/pi-herdsman/issues/1196)) ([e385f19](https://github.com/boadij/pi-herdsman/commit/e385f1908fbe058d7bd81f4a8e50f2cd34f0a40a))
* **ui:** make herdsman-stop role-relative across execution hierarchies ([#1189](https://github.com/boadij/pi-herdsman/issues/1189)) ([00cfef0](https://github.com/boadij/pi-herdsman/commit/00cfef0e0302ba6925e91761c3b3f08e1d67f1b5))


### Fixes

* **agent:** prevent transient owner-message failures ([#1190](https://github.com/boadij/pi-herdsman/issues/1190)) ([f678f03](https://github.com/boadij/pi-herdsman/commit/f678f0393afc344f7a5f0b75553a3492786deba4))

## [0.56.0](https://github.com/boadij/pi-herdsman/compare/v0.55.0...v0.56.0) (2026-11-29)


### ⚠ BREAKING CHANGES

* **definitions:** unify Coordinator profiles and support named Leads ([#1145](https://github.com/boadij/pi-herdsman/issues/1145))
* **api:** rename `continue_agent` to `resume_agent`; no callable alias.

### Features

* **chief:** discover projects and provision workspaces ([#1147](https://github.com/boadij/pi-herdsman/issues/1147)) ([18e2de1](https://github.com/boadij/pi-herdsman/commit/18e2de1641a9fda3e1fb39cd1988338ac11a5d75)), closes [#1141](https://github.com/boadij/pi-herdsman/issues/1141) [#1143](https://github.com/boadij/pi-herdsman/issues/1143)
* **chief:** provision projects and recover Manager sessions ([#1126](https://github.com/boadij/pi-herdsman/issues/1126)) ([5b5f246](https://github.com/boadij/pi-herdsman/commit/5b5f2464da76686aa5d098ea1b35086c5852fa51))
* **chief:** unify Coordinator startup and recovery ([#1149](https://github.com/boadij/pi-herdsman/issues/1149)) ([daa14c2](https://github.com/boadij/pi-herdsman/commit/daa14c25bb3c1a54fbf774218bca10ce1fc37822))
* **chief:** unify targeted and global hierarchy shutdown ([#1151](https://github.com/boadij/pi-herdsman/issues/1151)) ([169d1d6](https://github.com/boadij/pi-herdsman/commit/169d1d6a2702df89e5098dcf9610bbc40d7b1f94))
* **definitions:** unify Coordinator profiles and support named Leads ([#1145](https://github.com/boadij/pi-herdsman/issues/1145)) ([6528c4d](https://github.com/boadij/pi-herdsman/commit/6528c4de6d8f7ba5e3b96ad34b84f639810a6407))


### Fixes

* **chief:** resolve known repository sources and restore Manager transcripts ([#1153](https://github.com/boadij/pi-herdsman/issues/1153)) ([30ef687](https://github.com/boadij/pi-herdsman/commit/30ef687d15373bac9ab23fad9d50d2faab59d995))
* **coordination:** isolate Coordinator target bindings by session ([#1171](https://github.com/boadij/pi-herdsman/issues/1171)) ([33c716c](https://github.com/boadij/pi-herdsman/commit/33c716cfdc36e98ce4655213fb9f4b15ef281afa)), closes [#1170](https://github.com/boadij/pi-herdsman/issues/1170)
* **coordination:** unify live Coordinator discovery ([#1186](https://github.com/boadij/pi-herdsman/issues/1186)) ([7248c86](https://github.com/boadij/pi-herdsman/commit/7248c8628b66381a40631c7a88b746bc7e23f9d9))
* **instructions:** distinguish internal waiting from external monitoring ([#1179](https://github.com/boadij/pi-herdsman/issues/1179)) ([d68f382](https://github.com/boadij/pi-herdsman/commit/d68f3820ac4fba06a88d84bf0e44738b7840bce4)), closes [#1177](https://github.com/boadij/pi-herdsman/issues/1177)
* **lead:** preserve Flexible Lead on definition failures ([#1163](https://github.com/boadij/pi-herdsman/issues/1163)) ([4ff8914](https://github.com/boadij/pi-herdsman/commit/4ff891415522ef937d14513b6e5df2635e655a02))
* **smoke:** poll for observation acknowledgments ([#1161](https://github.com/boadij/pi-herdsman/issues/1161)) ([bb3639c](https://github.com/boadij/pi-herdsman/commit/bb3639c584a16ea6264c5c50d58ca1c41e18b4b2))
* **smoke:** verify exact runtime identity and lifecycle evidence ([#1181](https://github.com/boadij/pi-herdsman/issues/1181)) ([6d5bb79](https://github.com/boadij/pi-herdsman/commit/6d5bb791022741cd7a325da7e1bbe026aa5b6a31))
* **trust:** restore Manager trust inheritance for assigned Leads ([#1167](https://github.com/boadij/pi-herdsman/issues/1167)) ([239de6c](https://github.com/boadij/pi-herdsman/commit/239de6c50057e9bc014b99fcf16de69ff8cad99e))
* **ui:** resolve comparison targets for pinned delegation bases ([#1156](https://github.com/boadij/pi-herdsman/issues/1156)) ([95be881](https://github.com/boadij/pi-herdsman/commit/95be8816418ce621a224a808408b1231f47b1298))
* **ui:** respect branch-specific Git comparison targets ([#1148](https://github.com/boadij/pi-herdsman/issues/1148)) ([268a49d](https://github.com/boadij/pi-herdsman/commit/268a49db4f0585918fd04267f288b4fac7db0684))


### Performance

* **ci:** shard Windows native test validation ([#1182](https://github.com/boadij/pi-herdsman/issues/1182)) ([6f7bbf0](https://github.com/boadij/pi-herdsman/commit/6f7bbf0dc0c4f290b20e028ccfcfc3e946916da3))
* **ci:** streamline native test execution ([#1172](https://github.com/boadij/pi-herdsman/issues/1172)) ([b483dbb](https://github.com/boadij/pi-herdsman/commit/b483dbb69be50fcbd17db14432b4fa15f3fca240))
* **test:** reduce native suite critical path ([#1183](https://github.com/boadij/pi-herdsman/issues/1183)) ([3ca0f9c](https://github.com/boadij/pi-herdsman/commit/3ca0f9c44697f675532202d5e89a7c69a4b59d33))


### Refactoring

* **api:** rename continue_agent to resume_agent ([#1144](https://github.com/boadij/pi-herdsman/issues/1144)) ([97fde00](https://github.com/boadij/pi-herdsman/commit/97fde00960db2447eec46b1d2ad2e3e9ed3ba5b8))


### Documentation

* improve readability and progressive disclosure ([#1184](https://github.com/boadij/pi-herdsman/issues/1184)) ([e88d4da](https://github.com/boadij/pi-herdsman/commit/e88d4da800146137f839517a70a09eb450ae88c8))


### Tests

* **ci:** make lifecycle tests deterministic ([#1169](https://github.com/boadij/pi-herdsman/issues/1169)) ([20833f3](https://github.com/boadij/pi-herdsman/commit/20833f3bb947fe5639645d4f8948e11216f2be80))


### Other Changes

* **deps:** automate vendored GitHub skill updates ([#1157](https://github.com/boadij/pi-herdsman/issues/1157)) ([b9dd8d5](https://github.com/boadij/pi-herdsman/commit/b9dd8d5da4a7206836b66b41f0f00c2c8c5bd5de))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.15 ([#1187](https://github.com/boadij/pi-herdsman/issues/1187)) ([bdff89a](https://github.com/boadij/pi-herdsman/commit/bdff89a7cbb368e9cc98deb8cb57ef3b690ae8e2))
* **dev:** replace Prettier with Oxfmt ([#1173](https://github.com/boadij/pi-herdsman/issues/1173)) ([d04f57d](https://github.com/boadij/pi-herdsman/commit/d04f57dd9083b705438f67a13357f56bcd610520))
* **pi:** expose GitHub Stacks skill to project leads ([#1158](https://github.com/boadij/pi-herdsman/issues/1158)) ([532f704](https://github.com/boadij/pi-herdsman/commit/532f704d565438fa4edfc3cd2029e03894841512))
* **runtime:** adopt Pi 1.7.0 ([#1176](https://github.com/boadij/pi-herdsman/issues/1176)) ([645570a](https://github.com/boadij/pi-herdsman/commit/645570aabb08913bc8ac2c9eacc5725fb480a375)), closes [#1165](https://github.com/boadij/pi-herdsman/issues/1165)
* **ship:** add official GitHub Stacks skill ([#1155](https://github.com/boadij/pi-herdsman/issues/1155)) ([1cffb44](https://github.com/boadij/pi-herdsman/commit/1cffb44153bdd7e8db397d19af73ca8460aced4a))

## [0.55.0](https://github.com/boadij/pi-herdsman/compare/v0.54.0...v0.55.0) (2026-11-25)


### ⚠ BREAKING CHANGES

* **agents:** honor extension discovery independently of model selection ([#1130](https://github.com/boadij/pi-herdsman/issues/1130))
* expose role-specific supervisor messaging tools ([#1122](https://github.com/boadij/pi-herdsman/issues/1122))
* **ui:** flatten slash commands for action-first fuzzy discovery ([#1120](https://github.com/boadij/pi-herdsman/issues/1120))

### Features

* expose role-specific supervisor messaging tools ([#1122](https://github.com/boadij/pi-herdsman/issues/1122)) ([6a4f481](https://github.com/boadij/pi-herdsman/commit/6a4f4811ebe93b29cd1c590efd9321144fba09e6))
* **skills:** support native Code Mode skill loading ([#1116](https://github.com/boadij/pi-herdsman/issues/1116)) ([ab5389b](https://github.com/boadij/pi-herdsman/commit/ab5389b696b85dc39e0682c798acd1575700867d))
* **ui:** flatten slash commands for action-first fuzzy discovery ([#1120](https://github.com/boadij/pi-herdsman/issues/1120)) ([87cc3b2](https://github.com/boadij/pi-herdsman/commit/87cc3b231034c9e8e0efcee2e61827e1189e35e7))


### Fixes

* **agents:** honor extension discovery independently of model selection ([#1130](https://github.com/boadij/pi-herdsman/issues/1130)) ([eb14f89](https://github.com/boadij/pi-herdsman/commit/eb14f891f1aadf32d7cfb8722c6c90b70c8c9b2d))
* **agents:** settle durable handoffs across builds ([#1133](https://github.com/boadij/pi-herdsman/issues/1133)) ([f282284](https://github.com/boadij/pi-herdsman/commit/f282284cea033f870c2180f7f1c0fcc01f8c64ed))
* **manager:** preserve automatically activated Manager role ([#1119](https://github.com/boadij/pi-herdsman/issues/1119)) ([3413ee7](https://github.com/boadij/pi-herdsman/commit/3413ee715083ba4506f5b1134e163048a351ba1c))
* **runtime:** validate managed Pi launch prerequisites ([#1129](https://github.com/boadij/pi-herdsman/issues/1129)) ([c5af3ee](https://github.com/boadij/pi-herdsman/commit/c5af3ee84c12711af78dd9279b8d7c78e72f84f7))


### Performance

* **agents:** narrow specialist responsibilities and reuse completed work ([#1138](https://github.com/boadij/pi-herdsman/issues/1138)) ([bb30570](https://github.com/boadij/pi-herdsman/commit/bb30570bf366585ae8b0fada36867a4abac6424e))


### Refactoring

* **ui:** remove redundant Running agents menu ([#1134](https://github.com/boadij/pi-herdsman/issues/1134)) ([bed0089](https://github.com/boadij/pi-herdsman/commit/bed0089ab6eddb5d633c1372b115f546fab1cda1))


### Other Changes

* **deps:** update dependency @types/node to v22.20.7 ([#1131](https://github.com/boadij/pi-herdsman/issues/1131)) ([f1277b3](https://github.com/boadij/pi-herdsman/commit/f1277b31533aebfdd8a75828673d72f2123f83a7))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.13 ([#1112](https://github.com/boadij/pi-herdsman/issues/1112)) ([ffa0ac6](https://github.com/boadij/pi-herdsman/commit/ffa0ac6f9cd9a7a8750536d4e6bbd2f5fd919512))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.14 ([#1117](https://github.com/boadij/pi-herdsman/issues/1117)) ([0fa6d2c](https://github.com/boadij/pi-herdsman/commit/0fa6d2c0730b81b813c10d35766dec870ee902da))
* **runtime:** fully adopt Pi 1.6.1 ([#1139](https://github.com/boadij/pi-herdsman/issues/1139)) ([175b36e](https://github.com/boadij/pi-herdsman/commit/175b36e5af70a1e997744c85531582f2f6539f3a))

## [0.54.0](https://github.com/boadij/pi-herdsman/compare/v0.53.0...v0.54.0) (2026-11-23)


### Features

* **runtime:** expose loaded Herdsman build identity ([#1106](https://github.com/boadij/pi-herdsman/issues/1106)) ([b6f96dd](https://github.com/boadij/pi-herdsman/commit/b6f96dda1e391bcff6fabaef3eac591dd2c5a8e0))


### Fixes

* **ci:** start timeout cleanup before Windows diagnostics ([#1107](https://github.com/boadij/pi-herdsman/issues/1107)) ([6df852a](https://github.com/boadij/pi-herdsman/commit/6df852afd313663da04fbf7d2536d9ae23631fc5))
* **manager:** clarify replies to Chief ([#1105](https://github.com/boadij/pi-herdsman/issues/1105)) ([4437e11](https://github.com/boadij/pi-herdsman/commit/4437e116299711d79c9904b5b2772997b19f2eaa))
* **manager:** limit auto-activation to fresh sessions ([#1103](https://github.com/boadij/pi-herdsman/issues/1103)) ([4ad3c96](https://github.com/boadij/pi-herdsman/commit/4ad3c96e73af807cd8be95d21e1c7d3b290c1491))


### Performance

* **docker:** reuse cached layers between releases ([#1101](https://github.com/boadij/pi-herdsman/issues/1101)) ([575f0c2](https://github.com/boadij/pi-herdsman/commit/575f0c2fe2bfea2a1dbb47d983fb795e175140a0))


### Refactoring

* **release:** simplify guarded release workflow ([#1099](https://github.com/boadij/pi-herdsman/issues/1099)) ([be2d4d1](https://github.com/boadij/pi-herdsman/commit/be2d4d1e91c66de1546b59c8f526c72390e9a2cf))


### Other Changes

* **deps:** update dependency oxlint to v1.95.0 ([#1108](https://github.com/boadij/pi-herdsman/issues/1108)) ([e1a7209](https://github.com/boadij/pi-herdsman/commit/e1a7209310cc0ef553024192fd412cabd564510a))

## [0.53.0](https://github.com/boadij/pi-herdsman/compare/v0.52.1...v0.53.0) (2026-11-22)


### Features

* **agent:** allow task-scoped model and thinking overrides ([#1088](https://github.com/boadij/pi-herdsman/issues/1088)) ([033393b](https://github.com/boadij/pi-herdsman/commit/033393b1a7e7d887f81ddf7f8d4d671628b9cf5d))
* **agent:** expose effective model and thinking in Agent rosters ([#1095](https://github.com/boadij/pi-herdsman/issues/1095)) ([d65f629](https://github.com/boadij/pi-herdsman/commit/d65f629cb9c4e21db142dfede9929f6e65c6dc71))
* **delegation:** refresh cwd schema without reload ([#1089](https://github.com/boadij/pi-herdsman/issues/1089)) ([5b8193c](https://github.com/boadij/pi-herdsman/commit/5b8193c326a71b120c04f5c8a0615e951977d638))
* **session:** name ordinary and supervisory Pi sessions ([#1090](https://github.com/boadij/pi-herdsman/issues/1090)) ([25d3b3b](https://github.com/boadij/pi-herdsman/commit/25d3b3b9713e220bd5b66b724e6d630e38b80872))
* **skills:** provide intrinsic session-scoped skill loading ([#1082](https://github.com/boadij/pi-herdsman/issues/1082)) ([35f432f](https://github.com/boadij/pi-herdsman/commit/35f432f800bc2e39ba0fe9e02d5ca98d5254e933))


### Fixes

* **agent:** initialize model catalog when enabled mid-session ([#1097](https://github.com/boadij/pi-herdsman/issues/1097)) ([681fd17](https://github.com/boadij/pi-herdsman/commit/681fd174c117030502e0293d0f58b1fac00fe55d))
* **release:** verify approved squash payload and streamline preflight ([#1086](https://github.com/boadij/pi-herdsman/issues/1086)) ([858d0bc](https://github.com/boadij/pi-herdsman/commit/858d0bc507e52c91cd908816a13c9990323ef664))
* **ui:** clarify override model picker selections ([#1096](https://github.com/boadij/pi-herdsman/issues/1096)) ([7584f18](https://github.com/boadij/pi-herdsman/commit/7584f1843371569bbfd9a675cc75f1c2b52f2ed1))


### Documentation

* clarify feature implementation coordination ([#1094](https://github.com/boadij/pi-herdsman/issues/1094)) ([775de09](https://github.com/boadij/pi-herdsman/commit/775de09441af732b62ed05c50a9f34da1ecf4a75))
* **definitions:** correct model selector scoped-model description ([#1093](https://github.com/boadij/pi-herdsman/issues/1093)) ([13a840d](https://github.com/boadij/pi-herdsman/commit/13a840d3dcab8fef071e9dc58d3bab3f548ff90f))


### Tests

* **smoke:** disable Herdr onboarding and sounds by default ([#1098](https://github.com/boadij/pi-herdsman/issues/1098)) ([c1f046c](https://github.com/boadij/pi-herdsman/commit/c1f046ca4ee63eb9672657727e068095df6e33e6))

## [0.52.1](https://github.com/boadij/pi-herdsman/compare/v0.52.0...v0.52.1) (2026-11-21)


### Fixes

* **manager:** inherit Pi agent directory in worktree Leads ([#1076](https://github.com/boadij/pi-herdsman/issues/1076)) ([5d789a1](https://github.com/boadij/pi-herdsman/commit/5d789a104a69e35e841b3502e4f1fabe55304252)), closes [#1072](https://github.com/boadij/pi-herdsman/issues/1072)
* **ui:** allow managed Leads to focus Managers across builds ([#1073](https://github.com/boadij/pi-herdsman/issues/1073)) ([c5b35de](https://github.com/boadij/pi-herdsman/commit/c5b35deaf831008b4aa8864d0d1ef43d984e0176))
* **ui:** close remaining Agent startup status gap ([#1071](https://github.com/boadij/pi-herdsman/issues/1071)) ([f25bce5](https://github.com/boadij/pi-herdsman/commit/f25bce5c24ab333104d963e7d3c15495819c2964))
* **ui:** eliminate verified Agent startup flicker ([#1078](https://github.com/boadij/pi-herdsman/issues/1078)) ([b0fefa5](https://github.com/boadij/pi-herdsman/commit/b0fefa5bfabe041200b38a23a0553f9ab030d889))
* **ui:** preserve verified Agent startup status ([#1068](https://github.com/boadij/pi-herdsman/issues/1068)) ([bf65910](https://github.com/boadij/pi-herdsman/commit/bf6591034052461de36656b5337e3b4820c82819))


### Documentation

* **audit:** add workflow optimization lens ([#1069](https://github.com/boadij/pi-herdsman/issues/1069)) ([39b6b46](https://github.com/boadij/pi-herdsman/commit/39b6b464cab27420243ecbbb4f575a721482bea5))
* **contributors:** add recognition skill and refresh acknowledgments ([#1080](https://github.com/boadij/pi-herdsman/issues/1080)) ([dbee621](https://github.com/boadij/pi-herdsman/commit/dbee6210b4147eaa2bfd976928d1e09672df786f))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.11 ([#1067](https://github.com/boadij/pi-herdsman/issues/1067)) ([d75e6e7](https://github.com/boadij/pi-herdsman/commit/d75e6e7a0a0a9555c5c09bb50d3ed7feac873aaa))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.12 ([#1074](https://github.com/boadij/pi-herdsman/issues/1074)) ([f3e1ce8](https://github.com/boadij/pi-herdsman/commit/f3e1ce82c4ba597b15ef1156140bb9bb9b367668))
* **pi:** expose vendored GitHub CLI skill to project leads ([#1077](https://github.com/boadij/pi-herdsman/issues/1077)) ([2e92696](https://github.com/boadij/pi-herdsman/commit/2e926967801919a19925e3a6848cda48f9def992))
* **release:** streamline guarded release preparation ([#1070](https://github.com/boadij/pi-herdsman/issues/1070)) ([2c0abbe](https://github.com/boadij/pi-herdsman/commit/2c0abbe5da865fcb8b830600332d6b61229b2818))
* **runtime:** validate and adopt Pi 1.6.0 ([#1063](https://github.com/boadij/pi-herdsman/issues/1063)) ([37bae59](https://github.com/boadij/pi-herdsman/commit/37bae5982c95c9b653141193e445fee2cbaf5e6c))

## [0.52.0](https://github.com/boadij/pi-herdsman/compare/v0.51.0...v0.52.0) (2026-11-20)


### Features

* **agents:** add on-demand specialization audit skill ([#1037](https://github.com/boadij/pi-herdsman/issues/1037)) ([6d16824](https://github.com/boadij/pi-herdsman/commit/6d16824b1a4778fa328b4762b358c3f86505c40d))
* **agents:** include historical worktrees in specialization audits ([#1039](https://github.com/boadij/pi-herdsman/issues/1039)) ([6e4f5da](https://github.com/boadij/pi-herdsman/commit/6e4f5da6dbf950e6dfbb08e521c835e3dbde2ff8))
* **agent:** support opt-in working-directory delegation ([#1058](https://github.com/boadij/pi-herdsman/issues/1058)) ([aadb1d1](https://github.com/boadij/pi-herdsman/commit/aadb1d19891a0618a982a696c4388af2893edbd6))
* **peer:** add opt-out communication and federation controls ([#1059](https://github.com/boadij/pi-herdsman/issues/1059)) ([936b6a1](https://github.com/boadij/pi-herdsman/commit/936b6a1994794d1cf8df385af703e9424c26ee9f))
* **skills:** add on-demand Herdsman guide ([#1054](https://github.com/boadij/pi-herdsman/issues/1054)) ([10b38e4](https://github.com/boadij/pi-herdsman/commit/10b38e459769093d2b4ac992293e5574570d2926))


### Fixes

* **release:** restore editorial quality and reuse verified evidence ([#1038](https://github.com/boadij/pi-herdsman/issues/1038)) ([764f017](https://github.com/boadij/pi-herdsman/commit/764f017848d2bb5663a62462bb43a2a5334907a4))
* **supervision:** correct Manager-to-Chief message authority ([#1050](https://github.com/boadij/pi-herdsman/issues/1050)) ([c34f971](https://github.com/boadij/pi-herdsman/commit/c34f971bf35a1599d0f432ccd253df3aeccdf3c8))


### Refactoring

* **skills:** remove redundant root agents skill ([#1055](https://github.com/boadij/pi-herdsman/issues/1055)) ([ac75e1f](https://github.com/boadij/pi-herdsman/commit/ac75e1fe643714d4397fe3ccdfce81a50059fe12))
* **ui:** keep Herdsman menu documentation in sync ([#1061](https://github.com/boadij/pi-herdsman/issues/1061)) ([62ff45b](https://github.com/boadij/pi-herdsman/commit/62ff45b6dd7800c3b8752c01e9db9b2f9d7d47d0))
* **ui:** simplify Herdsman settings labels and choices ([#1060](https://github.com/boadij/pi-herdsman/issues/1060)) ([7ba3270](https://github.com/boadij/pi-herdsman/commit/7ba3270ad6fcaa96346d9aa1aa7c7c6fee941282))


### Documentation

* acknowledge gnuts community feedback ([#1046](https://github.com/boadij/pi-herdsman/issues/1046)) ([2331e25](https://github.com/boadij/pi-herdsman/commit/2331e25eb0262987ef1c31f67cb1526502a606ab))
* **agents:** document optional session inspector install ([#1044](https://github.com/boadij/pi-herdsman/issues/1044)) ([b1502af](https://github.com/boadij/pi-herdsman/commit/b1502af6a9fdf638808a1533b2f5bd0213099c3a))
* **agents:** explain recurring generalist specialization signal ([#1033](https://github.com/boadij/pi-herdsman/issues/1033)) ([85ee712](https://github.com/boadij/pi-herdsman/commit/85ee712654057ad7ff3109042ddd297761d79269))
* credit teicheld's Manager-to-Chief bug report ([#1052](https://github.com/boadij/pi-herdsman/issues/1052)) ([614c418](https://github.com/boadij/pi-herdsman/commit/614c41869ae5a13fdb124c6fe4704710317e65f8))
* **peer:** bundle machine pairing playbook ([#1051](https://github.com/boadij/pi-herdsman/issues/1051)) ([4708eea](https://github.com/boadij/pi-herdsman/commit/4708eea98a1e6adeee19e83a5aa073057ec94ead))
* **release:** refine GitHub and Discord presentation ([#1041](https://github.com/boadij/pi-herdsman/issues/1041)) ([6fc332c](https://github.com/boadij/pi-herdsman/commit/6fc332cfa89bfd564f068aa7d32a97a1729c2364))

## [0.51.0](https://github.com/boadij/pi-herdsman/compare/v0.50.1...v0.51.0) (2026-11-18)


### Features

* **agent:** enable native Code Mode for shipping agents ([#1035](https://github.com/boadij/pi-herdsman/issues/1035)) ([6709716](https://github.com/boadij/pi-herdsman/commit/6709716bff10b7dbffeda3b5761f9bf7bbaac941))
* **agents:** add ship and maintainer release tooling ([#1030](https://github.com/boadij/pi-herdsman/issues/1030)) ([9058d0f](https://github.com/boadij/pi-herdsman/commit/9058d0f189a5ee9fb34a0ffdc15caa71bee9a607))


### Fixes

* **container:** honor Pi package filters in SSH peer launcher ([#1029](https://github.com/boadij/pi-herdsman/issues/1029)) ([4f5f79a](https://github.com/boadij/pi-herdsman/commit/4f5f79a47cf3ae4fec816e83ff5d602759b99256))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.10 ([#1032](https://github.com/boadij/pi-herdsman/issues/1032)) ([e21bff7](https://github.com/boadij/pi-herdsman/commit/e21bff7dbec9b280bf50ebfef1ecafb6848c30cf))

## [0.50.1](https://github.com/boadij/pi-herdsman/compare/v0.50.0...v0.50.1) (2026-11-18)


### Fixes

* **agent:** reliably load bundled researcher extensions ([#1027](https://github.com/boadij/pi-herdsman/issues/1027)) ([8b4144a](https://github.com/boadij/pi-herdsman/commit/8b4144ac0a1a23e2f8a174c9cda8e0fbaed25498))
* **container:** keep SSH available on ambiguous Herdsman selections ([#1028](https://github.com/boadij/pi-herdsman/issues/1028)) ([98c43b1](https://github.com/boadij/pi-herdsman/commit/98c43b11743e905b482646ce67f436c5913133cf))
* **docker:** make setup predictable and preserve existing deployments ([#1022](https://github.com/boadij/pi-herdsman/issues/1022)) ([642ec14](https://github.com/boadij/pi-herdsman/commit/642ec1474e4e327b3e7c41567957f7174285a0fc))
* **docker:** protect piped setup and deleted directories ([#1024](https://github.com/boadij/pi-herdsman/issues/1024)) ([9665f2f](https://github.com/boadij/pi-herdsman/commit/9665f2f60766f4152d81878fec538c10c93a49c2))
* **docker:** support legacy Compose across sudo ([#1026](https://github.com/boadij/pi-herdsman/issues/1026)) ([aa3f92f](https://github.com/boadij/pi-herdsman/commit/aa3f92f9e00a338e43ee018b851693196455d978))

## [0.50.0](https://github.com/boadij/pi-herdsman/compare/v0.49.0...v0.50.0) (2026-11-17)


### ⚠ BREAKING CHANGES

* **ui:** simplify Herdsman navigation and Manager approvals ([#1011](https://github.com/boadij/pi-herdsman/issues/1011))

### Features

* **lead:** enable optional CodeMode for Flexible Lead ([#1012](https://github.com/boadij/pi-herdsman/issues/1012)) ([128655a](https://github.com/boadij/pi-herdsman/commit/128655a3e4cd9424201a8a6ac58de9e5070a5a28))
* **ui:** simplify Herdsman navigation and Manager approvals ([#1011](https://github.com/boadij/pi-herdsman/issues/1011)) ([a971f8e](https://github.com/boadij/pi-herdsman/commit/a971f8e316a01eea13dc3e6e767fff8a19e55ca2))


### Fixes

* **container:** recognize absolute Windows package paths ([#1021](https://github.com/boadij/pi-herdsman/issues/1021)) ([5bc3ce9](https://github.com/boadij/pi-herdsman/commit/5bc3ce9d2bed00e49c5cf902c0cf7fcf00fe1570))
* **container:** resolve peer bridge from selected Pi package ([#1020](https://github.com/boadij/pi-herdsman/issues/1020)) ([e56a610](https://github.com/boadij/pi-herdsman/commit/e56a6109c2b1cd09a80cf3e836a6cb12a5019551))
* **docker:** automatically provision SSH login identity ([#1014](https://github.com/boadij/pi-herdsman/issues/1014)) ([8d56f4d](https://github.com/boadij/pi-herdsman/commit/8d56f4da2a14ed5675d8c123240249e238e85ef6))
* **instructions:** respect verified authority and human decisions ([#1017](https://github.com/boadij/pi-herdsman/issues/1017)) ([a0d692f](https://github.com/boadij/pi-herdsman/commit/a0d692f84484988083bd76abb769687b4c54695d))
* **ui:** show Lead mode only for ordinary Leads ([#1018](https://github.com/boadij/pi-herdsman/issues/1018)) ([9d037d5](https://github.com/boadij/pi-herdsman/commit/9d037d57665f9cb1bc622349fabf2d4d871c6c1b))


### Documentation

* recognize six community contributors ([#1016](https://github.com/boadij/pi-herdsman/issues/1016)) ([f7981b6](https://github.com/boadij/pi-herdsman/commit/f7981b6d2d2fbccb614bb6d7ae10173700de5a89))

## [0.49.0](https://github.com/boadij/pi-herdsman/compare/v0.48.0...v0.49.0) (2026-11-16)


### Features

* **docker:** support standalone cross-platform setup ([#988](https://github.com/boadij/pi-herdsman/issues/988)) ([f051582](https://github.com/boadij/pi-herdsman/commit/f051582e2a25c8a989fe0cb959a4aee7985e499c))


### Fixes

* **agent:** distinguish owner input from notifications ([#1004](https://github.com/boadij/pi-herdsman/issues/1004)) ([dacffc6](https://github.com/boadij/pi-herdsman/commit/dacffc628ef6839340c415191a67bd3bbe2c3210)), closes [#998](https://github.com/boadij/pi-herdsman/issues/998)
* **coordination:** clarify assignment and execution routing ([#1005](https://github.com/boadij/pi-herdsman/issues/1005)) ([51aa9fe](https://github.com/boadij/pi-herdsman/commit/51aa9fe4a99931731fdef06c061059b05d4152f4)), closes [#990](https://github.com/boadij/pi-herdsman/issues/990) [#997](https://github.com/boadij/pi-herdsman/issues/997)
* **coordination:** clarify identity, capabilities, and decision boundaries ([#996](https://github.com/boadij/pi-herdsman/issues/996)) ([7eecae3](https://github.com/boadij/pi-herdsman/commit/7eecae30fa6481e07200831e667ae2d55a35af3d))
* **lead:** preserve inherited tools across tree navigation ([#1010](https://github.com/boadij/pi-herdsman/issues/1010)) ([764a85e](https://github.com/boadij/pi-herdsman/commit/764a85e47c77d7a121d0f445776a92fbf248881a)), closes [#1006](https://github.com/boadij/pi-herdsman/issues/1006)


### Performance

* **context:** keep Agent guidance decision-specific ([#1001](https://github.com/boadij/pi-herdsman/issues/1001)) ([2312f82](https://github.com/boadij/pi-herdsman/commit/2312f829f331f6466647e6983588c1d3dbc8d5f3)), closes [#993](https://github.com/boadij/pi-herdsman/issues/993)


### Documentation

* correct stale contracts and simplify documentation ownership ([#1000](https://github.com/boadij/pi-herdsman/issues/1000)) ([fc53c00](https://github.com/boadij/pi-herdsman/commit/fc53c00b340d99a75fe4f25d9443294507f91eaa))
* run corrective validation before final formatting ([#994](https://github.com/boadij/pi-herdsman/issues/994)) ([c96a296](https://github.com/boadij/pi-herdsman/commit/c96a296345b7736dad301578c91354134f0fb94e))


### Tests

* **runtime:** isolate inherited model restoration in tests ([#1003](https://github.com/boadij/pi-herdsman/issues/1003)) ([ce17148](https://github.com/boadij/pi-herdsman/commit/ce17148916ab60c887054766e6b60ae285494b4b))


### Other Changes

* **deps:** update dependency oxlint to v1.94.0 ([#1009](https://github.com/boadij/pi-herdsman/issues/1009)) ([1f545cd](https://github.com/boadij/pi-herdsman/commit/1f545cd144211b0704fc44a691c8789b1ab89b9a))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.9 ([#1008](https://github.com/boadij/pi-herdsman/issues/1008)) ([bc706be](https://github.com/boadij/pi-herdsman/commit/bc706be7c76088091184eeb8812f8bf35ec8f624))

## [0.48.0](https://github.com/boadij/pi-herdsman/compare/v0.47.1...v0.48.0) (2026-11-15)


### Features

* **docker:** add guided setup and persistent SSH client identity ([#986](https://github.com/boadij/pi-herdsman/issues/986)) ([645b498](https://github.com/boadij/pi-herdsman/commit/645b49853391feb88ce181eed2edefe166780005))


### Fixes

* **docker:** accept tailnet DNS in Tailscale overlay ([#983](https://github.com/boadij/pi-herdsman/issues/983)) ([4c76b10](https://github.com/boadij/pi-herdsman/commit/4c76b1092feb410347a0c8acfb90f390d1159ebe))

## [0.47.1](https://github.com/boadij/pi-herdsman/compare/v0.47.0...v0.47.1) (2026-11-14)


### Refactoring

* **instructions:** deduplicate coordinator role headings ([#979](https://github.com/boadij/pi-herdsman/issues/979)) ([b3ef842](https://github.com/boadij/pi-herdsman/commit/b3ef842932d1a24cd8b0fb117f9983ba04d4f141))


### Documentation

* **agents:** explain specialization and harness composition ([#982](https://github.com/boadij/pi-herdsman/issues/982)) ([45d267b](https://github.com/boadij/pi-herdsman/commit/45d267ba24faef50ce5337fe37dd64b9dc4e75eb))


### Tests

* **ci:** initialize only required federation roles ([#980](https://github.com/boadij/pi-herdsman/issues/980)) ([28de378](https://github.com/boadij/pi-herdsman/commit/28de378bb856d27257711c8d7d87bad0a18eb48f))

## [0.47.0](https://github.com/boadij/pi-herdsman/compare/v0.46.0...v0.47.0) (2026-11-14)


### Features

* **context:** scope bundled agents and managed leads to worktrees ([#973](https://github.com/boadij/pi-herdsman/issues/973)) ([f273fb7](https://github.com/boadij/pi-herdsman/commit/f273fb752277e4099bcaea1e007237e82ace2aed))
* **onboarding:** integrate optional web access ([#965](https://github.com/boadij/pi-herdsman/issues/965)) ([4c4e0c8](https://github.com/boadij/pi-herdsman/commit/4c4e0c8df03d5e353af9664abae07d8d3e71e523))


### Fixes

* **agent:** preserve provider causes in execution-error results ([#966](https://github.com/boadij/pi-herdsman/issues/966)) ([c7c610b](https://github.com/boadij/pi-herdsman/commit/c7c610b0bf3b9add9c47ad77160d2a1a986a09fa))
* **agent:** surface Pi errors on Herdr startup timeout ([#972](https://github.com/boadij/pi-herdsman/issues/972)) ([f90310a](https://github.com/boadij/pi-herdsman/commit/f90310a45ec28d610f92cdf8865b9bb9d6515d91))
* **evidence:** expose retained refs in initial Lead assignments ([#968](https://github.com/boadij/pi-herdsman/issues/968)) ([31b2e2c](https://github.com/boadij/pi-herdsman/commit/31b2e2ca5649a950693d2eecea4d76dfb2654890))
* **instructions:** clarify internal message provenance ([#976](https://github.com/boadij/pi-herdsman/issues/976)) ([a8456a2](https://github.com/boadij/pi-herdsman/commit/a8456a20f28d6fc9cbfc52cd8cb0524abeed6639))
* **recovery:** recover verified orphaned agent panes ([#974](https://github.com/boadij/pi-herdsman/issues/974)) ([93bb4ec](https://github.com/boadij/pi-herdsman/commit/93bb4ec6cabb01f62c69c4778aaf1cd2a55f3543))


### Documentation

* credit [@aholbreich](https://github.com/aholbreich) for PR [#966](https://github.com/boadij/pi-herdsman/issues/966) ([#977](https://github.com/boadij/pi-herdsman/issues/977)) ([80b40a4](https://github.com/boadij/pi-herdsman/commit/80b40a4b50a98a60bfc90b73063ec2467b808f77))

## [0.46.0](https://github.com/boadij/pi-herdsman/compare/v0.45.0...v0.46.0) (2026-11-13)


### Features

* **agents:** extend generic bootstrap and remove PCC integration ([#951](https://github.com/boadij/pi-herdsman/issues/951)) ([da8ade3](https://github.com/boadij/pi-herdsman/commit/da8ade376656599e7186cb38b8a6ab2db0855364)), closes [#637](https://github.com/boadij/pi-herdsman/issues/637)
* **config:** support array modifiers in definition overlays ([#941](https://github.com/boadij/pi-herdsman/issues/941)) ([53b5df9](https://github.com/boadij/pi-herdsman/commit/53b5df946216c5c2d793cd03c399d3758dcf648e))
* **container:** support persistent native Pi self-updates ([#945](https://github.com/boadij/pi-herdsman/issues/945)) ([c95877a](https://github.com/boadij/pi-herdsman/commit/c95877a5a02cb81d7820c502bdd6188409bb37de))
* **dev:** add one-command setup for worktree hooks ([#947](https://github.com/boadij/pi-herdsman/issues/947)) ([6af00b4](https://github.com/boadij/pi-herdsman/commit/6af00b4b7ecd20a0f1d157768d34b6c9e8ffdd51))
* **ui:** inspect effective instruction composition in Details ([#946](https://github.com/boadij/pi-herdsman/issues/946)) ([ec84045](https://github.com/boadij/pi-herdsman/commit/ec840458c57c09b4469f54f4f1cf89ef8636ad73)), closes [#942](https://github.com/boadij/pi-herdsman/issues/942)


### Fixes

* **dev:** repair hook setup in copied repositories ([#957](https://github.com/boadij/pi-herdsman/issues/957)) ([9bf4466](https://github.com/boadij/pi-herdsman/commit/9bf4466d8782dcc819f4973e462f6d74ced0f60b))
* **ui:** present effective instructions as sequential Markdown sections ([#956](https://github.com/boadij/pi-herdsman/issues/956)) ([0519349](https://github.com/boadij/pi-herdsman/commit/0519349e4998bed90cfc2e6435f22c16bf26a82a))
* **ui:** restore chat scrolling for effective instruction details ([#953](https://github.com/boadij/pi-herdsman/issues/953)) ([556e9c2](https://github.com/boadij/pi-herdsman/commit/556e9c2df47f82963d56f10315e16c790ad7e961))


### Documentation

* introduce emergent agentic workflows ([#959](https://github.com/boadij/pi-herdsman/issues/959)) ([9d1b078](https://github.com/boadij/pi-herdsman/commit/9d1b078a29604ac04f59d28214865a914d97b701))
* refresh community contributor acknowledgments ([#964](https://github.com/boadij/pi-herdsman/issues/964)) ([8e9f371](https://github.com/boadij/pi-herdsman/commit/8e9f3713543452399924b1125c6462b1a4a86927))
* streamline README onboarding and mobile layout ([#960](https://github.com/boadij/pi-herdsman/issues/960)) ([278d5d2](https://github.com/boadij/pi-herdsman/commit/278d5d2ba6fe82b0e156952a4fd4c6f382168d80))


### Tests

* **ci:** require minimal ordinary Lead federation acceptance ([#954](https://github.com/boadij/pi-herdsman/issues/954)) ([35418b4](https://github.com/boadij/pi-herdsman/commit/35418b452731f8433bb4dbc92a5ad2e618ce4d06))
* **ci:** use minimal Manager federation acceptance ([#948](https://github.com/boadij/pi-herdsman/issues/948)) ([57c5a4f](https://github.com/boadij/pi-herdsman/commit/57c5a4f6f304df2aec791c144f8a1dae7b190774)), closes [#588](https://github.com/boadij/pi-herdsman/issues/588)
* **ci:** verify Manager activation through live authority ([#962](https://github.com/boadij/pi-herdsman/issues/962)) ([534aea1](https://github.com/boadij/pi-herdsman/commit/534aea13bde5d27c2241da91d3baa4682ec031e0)), closes [#934](https://github.com/boadij/pi-herdsman/issues/934)


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.8 ([#958](https://github.com/boadij/pi-herdsman/issues/958)) ([17e680b](https://github.com/boadij/pi-herdsman/commit/17e680b175a6449d8b1d8a3976279a370b0b33dc))
* **deps:** update npm non-major updates ([#935](https://github.com/boadij/pi-herdsman/issues/935)) ([6193198](https://github.com/boadij/pi-herdsman/commit/6193198849f37049e9038dc6bbe159ef10ed5aed))
* **deps:** update tailscale/tailscale docker tag to v1.104.7 ([#949](https://github.com/boadij/pi-herdsman/issues/949)) ([f6e8ff9](https://github.com/boadij/pi-herdsman/commit/f6e8ff953acc993dde4945fb08d3e5042868068b))
* **types:** enforce strict checking across all TypeScript sources ([#961](https://github.com/boadij/pi-herdsman/issues/961)) ([1955406](https://github.com/boadij/pi-herdsman/commit/1955406254edc2f0b8b6158fb75c2afd3c1e22ee))

## [0.45.0](https://github.com/boadij/pi-herdsman/compare/v0.44.0...v0.45.0) (2026-11-12)


### Features

* **agent:** distinguish owner notifications from blocking requests ([#917](https://github.com/boadij/pi-herdsman/issues/917)) ([1b96b23](https://github.com/boadij/pi-herdsman/commit/1b96b239b821517f4cb2c4e5f70392e37076d87f))


### Fixes

* **agent:** prevent duplicate owner notifications and improve presentation ([#926](https://github.com/boadij/pi-herdsman/issues/926)) ([6933cb5](https://github.com/boadij/pi-herdsman/commit/6933cb5871c6e9dcacaf619c513138153b71b689))
* **supervision:** restore Chief access to non-Git ordinary Leads ([#937](https://github.com/boadij/pi-herdsman/issues/937)) ([b0e3fa5](https://github.com/boadij/pi-herdsman/commit/b0e3fa5b4850ccd86f9448d6e1bbf1a42512afaf)), closes [#918](https://github.com/boadij/pi-herdsman/issues/918)
* **ui:** restore live tool metadata in managed Agent status headers ([#929](https://github.com/boadij/pi-herdsman/issues/929)) ([56b1f37](https://github.com/boadij/pi-herdsman/commit/56b1f37b46b45acc9b4906154711ab9aaadd3a59))


### Performance

* **agent:** batch concurrent health attention into one owner turn ([#924](https://github.com/boadij/pi-herdsman/issues/924)) ([8a26269](https://github.com/boadij/pi-herdsman/commit/8a26269c52c1da48bae312b877a1b2017a59ad8e))


### Documentation

* prefer Code Mode-compatible tool interfaces ([#921](https://github.com/boadij/pi-herdsman/issues/921)) ([eb9ad4d](https://github.com/boadij/pi-herdsman/commit/eb9ad4da6ac946d880ec6d479b9af3bf077e0950))
* prefer recipient-side fan-in at existing boundaries ([#920](https://github.com/boadij/pi-herdsman/issues/920)) ([2e27a6b](https://github.com/boadij/pi-herdsman/commit/2e27a6bfc97f378d9fd7e6ed5ecd83c20a7e4a6f))


### Tests

* **ci:** stabilize supervision and peer federation waits ([#936](https://github.com/boadij/pi-herdsman/issues/936)) ([23b29e1](https://github.com/boadij/pi-herdsman/commit/23b29e181c6eb85bed02c6c4a1b3042bae39af73))
* stabilize Windows-sensitive test waits ([#931](https://github.com/boadij/pi-herdsman/issues/931)) ([ce0142f](https://github.com/boadij/pi-herdsman/commit/ce0142fd18675f9ee5ba1417219bf0ebe8bc4ebd))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.7 ([#938](https://github.com/boadij/pi-herdsman/issues/938)) ([24722dd](https://github.com/boadij/pi-herdsman/commit/24722dd70ba6e64a763a67371bd62519a9b24370))
* **deps:** update node.js to v26.13.1 ([#932](https://github.com/boadij/pi-herdsman/issues/932)) ([64f94f2](https://github.com/boadij/pi-herdsman/commit/64f94f2a9d21f692076a994d3df14109282f349e))
* **runtime:** adopt Pi 1.5.1 ([#923](https://github.com/boadij/pi-herdsman/issues/923)) ([ab069a4](https://github.com/boadij/pi-herdsman/commit/ab069a4e3f485427f7b8210c904a9bd2e1609d81))
* **runtime:** adopt Pi 1.5.2 ([#939](https://github.com/boadij/pi-herdsman/issues/939)) ([de8e9d2](https://github.com/boadij/pi-herdsman/commit/de8e9d297f3b11eefcd7793872cf699d12063844))

## [0.44.0](https://github.com/boadij/pi-herdsman/compare/v0.43.0...v0.44.0) (2026-11-11)


### Features

* **coordination:** batch compatible recipient messages and results ([#909](https://github.com/boadij/pi-herdsman/issues/909)) ([258f30f](https://github.com/boadij/pi-herdsman/commit/258f30f011ba345e1ff94b233549e8ea64567916))


### Fixes

* **manager:** gate integration on verified Lead handoff ([#914](https://github.com/boadij/pi-herdsman/issues/914)) ([7bead47](https://github.com/boadij/pi-herdsman/commit/7bead4721c99a920c30aa1abcc0331be46e12f5c))
* **roles:** share tool policy and verify native authorization ([#912](https://github.com/boadij/pi-herdsman/issues/912)) ([e79d9a5](https://github.com/boadij/pi-herdsman/commit/e79d9a5f5181933f69300e2079a8dac821eefd7c))
* **runtime:** align Chief identity across role transitions ([#906](https://github.com/boadij/pi-herdsman/issues/906)) ([098632b](https://github.com/boadij/pi-herdsman/commit/098632b85451b8299b2a15a659426add3490ccdb))
* **smoke:** acknowledge continuation results regardless of message order ([#916](https://github.com/boadij/pi-herdsman/issues/916)) ([5f739d6](https://github.com/boadij/pi-herdsman/commit/5f739d6fd06c4561b8d11eeb79eaef7d00610da2)), closes [#522](https://github.com/boadij/pi-herdsman/issues/522)


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.6 ([#915](https://github.com/boadij/pi-herdsman/issues/915)) ([5b1c2b6](https://github.com/boadij/pi-herdsman/commit/5b1c2b62ddac83a6a5f65e6eef04fea187af3f79))

## [0.43.0](https://github.com/boadij/pi-herdsman/compare/v0.42.1...v0.43.0) (2026-11-09)


### Features

* **coordination:** expose sender checkout and manager Git context ([#901](https://github.com/boadij/pi-herdsman/issues/901)) ([2835bec](https://github.com/boadij/pi-herdsman/commit/2835becb93de0733901f3e829e099d5016da156f))
* **manager:** integrate conflict-free divergent Lead branches ([#900](https://github.com/boadij/pi-herdsman/issues/900)) ([e22667e](https://github.com/boadij/pi-herdsman/commit/e22667ece54c11b9fcda75c451f62288155479cf))
* **tools:** enable native Code Mode in bundled roles ([#888](https://github.com/boadij/pi-herdsman/issues/888)) ([7988a63](https://github.com/boadij/pi-herdsman/commit/7988a631e5a768abe6f41caad5dceb926d9b40ed))
* **tools:** support native Code Mode Agent delegation ([#889](https://github.com/boadij/pi-herdsman/issues/889)) ([807e386](https://github.com/boadij/pi-herdsman/commit/807e386a8afb2cffa14bb169e379170d5489324a))
* **ui:** show checkout Git state in Lead and Manager headers ([#896](https://github.com/boadij/pi-herdsman/issues/896)) ([750555e](https://github.com/boadij/pi-herdsman/commit/750555e1d81ebec75917d6dae2cb313bf1eab8bb))
* **ui:** show Git diff stats in managed Lead status widget ([#894](https://github.com/boadij/pi-herdsman/issues/894)) ([e20c619](https://github.com/boadij/pi-herdsman/commit/e20c61959afef00f01368105f2b81b0aa9803fa6))
* **ui:** show live session activity in status headers ([#902](https://github.com/boadij/pi-herdsman/issues/902)) ([581e6b1](https://github.com/boadij/pi-herdsman/commit/581e6b1b511fef3f862e694985587d01f1ef2ccc))


### Fixes

* **agent:** allow steering while waiting for child work ([#887](https://github.com/boadij/pi-herdsman/issues/887)) ([fbd27ea](https://github.com/boadij/pi-herdsman/commit/fbd27ea44035c9e9439a9c787577e4705be05318))
* **agents:** enable extension discovery for pinned models ([#883](https://github.com/boadij/pi-herdsman/issues/883)) ([df4a1e4](https://github.com/boadij/pi-herdsman/commit/df4a1e4bce3adb5326d35ea6770404232afce10e))
* **config:** isolate misplaced definitions ([#884](https://github.com/boadij/pi-herdsman/issues/884)) ([a4dcb99](https://github.com/boadij/pi-herdsman/commit/a4dcb99de47d74612a706fb4b21e1b0783aafc67))
* **lead:** enforce managed tool policy across reload and dispatch ([#893](https://github.com/boadij/pi-herdsman/issues/893)) ([bc45018](https://github.com/boadij/pi-herdsman/commit/bc450187f9f0bd131bb937bbced80c46e30e3e5a)), closes [#309](https://github.com/boadij/pi-herdsman/issues/309)
* **smoke:** retain verified root process identity during core acceptance ([#899](https://github.com/boadij/pi-herdsman/issues/899)) ([a32aacb](https://github.com/boadij/pi-herdsman/commit/a32aacbecf5ade73e161b0dcfa3b71edea9d8cc9)), closes [#897](https://github.com/boadij/pi-herdsman/issues/897)
* **tools:** support native code-mode coordination ([#885](https://github.com/boadij/pi-herdsman/issues/885)) ([44d6826](https://github.com/boadij/pi-herdsman/commit/44d682677c7d8b587397669bc78001a65143ecdf))


### Documentation

* keep AGENTS.md code map synchronized ([#891](https://github.com/boadij/pi-herdsman/issues/891)) ([54eb5c0](https://github.com/boadij/pi-herdsman/commit/54eb5c06089473fa3a05b0bac6858089c613f9d4))
* recognize community contributors ([#878](https://github.com/boadij/pi-herdsman/issues/878)) ([d19f045](https://github.com/boadij/pi-herdsman/commit/d19f04534ecc79a91637c3a725d64a5ce8c48d7e))
* replace obsolete backlog instructions with issue-reporting guidance ([#892](https://github.com/boadij/pi-herdsman/issues/892)) ([2f5d96b](https://github.com/boadij/pi-herdsman/commit/2f5d96bc030ab0bf6333eb793458c3f0d9433881))


### Tests

* tighten TypeScript fixture contracts ([#898](https://github.com/boadij/pi-herdsman/issues/898)) ([be407ed](https://github.com/boadij/pi-herdsman/commit/be407ed92a516658eeabd205eee33d4963a77146))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.5 ([#890](https://github.com/boadij/pi-herdsman/issues/890)) ([89943fe](https://github.com/boadij/pi-herdsman/commit/89943fe9ad9ad0f675e64d1f8a6f92140299246f))
* **ui:** subtly emphasize status header roles ([#903](https://github.com/boadij/pi-herdsman/issues/903)) ([df5883c](https://github.com/boadij/pi-herdsman/commit/df5883cfdbec2dc31645d540dc0d621be9d11299))

## [0.42.1](https://github.com/boadij/pi-herdsman/compare/v0.42.0...v0.42.1) (2026-11-08)


### Fixes

* **agent:** retain ask_owner attachment errors in empty results ([#874](https://github.com/boadij/pi-herdsman/issues/874)) ([97ba8fc](https://github.com/boadij/pi-herdsman/commit/97ba8fc87fc30b3ccf9964e59526d6d3167ae9c3)), closes [#870](https://github.com/boadij/pi-herdsman/issues/870) [#871](https://github.com/boadij/pi-herdsman/issues/871)
* **agent:** show nested descendants in the root status tree promptly ([#877](https://github.com/boadij/pi-herdsman/issues/877)) ([0f32d7e](https://github.com/boadij/pi-herdsman/commit/0f32d7e6a77d519e089f836159b4d0ccbedcc06c))


### Documentation

* guide agents to file evidence-grounded issues ([#875](https://github.com/boadij/pi-herdsman/issues/875)) ([2d9a90d](https://github.com/boadij/pi-herdsman/commit/2d9a90d982cb759a6ea0d806a20eb070a7d0a9c4))

## [0.42.0](https://github.com/boadij/pi-herdsman/compare/v0.41.0...v0.42.0) (2026-11-07)


### Features

* **agents:** add a configurable maximum agent nesting depth ([#866](https://github.com/boadij/pi-herdsman/issues/866)) ([787601a](https://github.com/boadij/pi-herdsman/commit/787601a0faf35940f247d5e8c2ce031268491923))


### Fixes

* **agent:** preserve extension-backed models on continuation ([#864](https://github.com/boadij/pi-herdsman/issues/864)) ([8909d29](https://github.com/boadij/pi-herdsman/commit/8909d29e25aae6da8f8282310be1202864e98b86))
* **manager:** enforce tool policy across late registration ([#868](https://github.com/boadij/pi-herdsman/issues/868)) ([2e189b2](https://github.com/boadij/pi-herdsman/commit/2e189b2e73844687cf46afcdcbe06ec43a5e6e82)), closes [#832](https://github.com/boadij/pi-herdsman/issues/832)


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.4 ([#873](https://github.com/boadij/pi-herdsman/issues/873)) ([c1fd32b](https://github.com/boadij/pi-herdsman/commit/c1fd32bc71646d1989222a9d626d1de5453ead7f))

## [0.41.0](https://github.com/boadij/pi-herdsman/compare/v0.40.0...v0.41.0) (2026-11-07)


### ⚠ BREAKING CHANGES

* **agent:** rename close_agent to stop_agent ([#860](https://github.com/boadij/pi-herdsman/issues/860))

### Fixes

* **agent:** allow continuation after empty mailbox cleanup ([#847](https://github.com/boadij/pi-herdsman/issues/847)) ([83670d9](https://github.com/boadij/pi-herdsman/commit/83670d9eaa4e3f0da3d8e994d026ff49a79dc1f6)), closes [#842](https://github.com/boadij/pi-herdsman/issues/842)
* **ci:** align test suite deadline across platforms ([#851](https://github.com/boadij/pi-herdsman/issues/851)) ([2c37524](https://github.com/boadij/pi-herdsman/commit/2c37524eacdeaafa263b9ffd2778291adead2956))
* **container:** persist optional Compose deployment selections ([#863](https://github.com/boadij/pi-herdsman/issues/863)) ([330dac4](https://github.com/boadij/pi-herdsman/commit/330dac42155fe02601c178f6139839115b81e995))
* detect non-repository folders on non-English locales ([#835](https://github.com/boadij/pi-herdsman/issues/835)) ([c34719b](https://github.com/boadij/pi-herdsman/commit/c34719b7cb511ca0082613908a3efa6e9b96930a))
* **manager:** avoid speculative cross-lead coordination ([#859](https://github.com/boadij/pi-herdsman/issues/859)) ([ae49f01](https://github.com/boadij/pi-herdsman/commit/ae49f017353671be04f141f5696c3ca17829aecb)), closes [#858](https://github.com/boadij/pi-herdsman/issues/858)
* **manager:** reject submodule-blocked removal before Lead shutdown ([#844](https://github.com/boadij/pi-herdsman/issues/844)) ([69ddb22](https://github.com/boadij/pi-herdsman/commit/69ddb220ce71c30d2bb54f66b9f029b567d8231f))
* **manager:** remove verified worktrees without Pi session-file provenance ([#855](https://github.com/boadij/pi-herdsman/issues/855)) ([3886f89](https://github.com/boadij/pi-herdsman/commit/3886f89c3e17e6527e580a81f0a607a1655bf961)), closes [#854](https://github.com/boadij/pi-herdsman/issues/854)
* **manager:** wait for assignment authority during delegation ([#848](https://github.com/boadij/pi-herdsman/issues/848)) ([b524e40](https://github.com/boadij/pi-herdsman/commit/b524e406201366fa58a352524a49c1dd53afb003)), closes [#845](https://github.com/boadij/pi-herdsman/issues/845)
* **supervision:** consolidate managed Lead reporting guidance ([#856](https://github.com/boadij/pi-herdsman/issues/856)) ([3edf381](https://github.com/boadij/pi-herdsman/commit/3edf3813999a19dfba0f441db001ee2121eb91ca))
* **trust:** preserve managed worktree trust through nested agents ([#852](https://github.com/boadij/pi-herdsman/issues/852)) ([68a04c0](https://github.com/boadij/pi-herdsman/commit/68a04c08c3676b1e0525a11732a0a869012b4ae6))
* **types:** eliminate TypeScript and Oxlint diagnostics ([#836](https://github.com/boadij/pi-herdsman/issues/836)) ([833369d](https://github.com/boadij/pi-herdsman/commit/833369db84c82b1f1fc6e06f964bfec1b37860f6))


### Refactoring

* **agent:** rename close_agent to stop_agent ([#860](https://github.com/boadij/pi-herdsman/issues/860)) ([e04a708](https://github.com/boadij/pi-herdsman/commit/e04a708c1075d4bf62fc4dc5fdc72a4aea424e49))
* **test:** remove verified Oxlint warnings ([#833](https://github.com/boadij/pi-herdsman/issues/833)) ([c83163b](https://github.com/boadij/pi-herdsman/commit/c83163b99ebd41a50c743944dc9a8c69f2eeb42a))
* **trust:** inherit Manager trust for managed worktrees ([#857](https://github.com/boadij/pi-herdsman/issues/857)) ([0a4a233](https://github.com/boadij/pi-herdsman/commit/0a4a233d500cb023c57285a10462fadffc2a76ea))


### Documentation

* **agents:** include static quality in local validation gate ([#849](https://github.com/boadij/pi-herdsman/issues/849)) ([0060b7f](https://github.com/boadij/pi-herdsman/commit/0060b7f0f81d2dbaa7757754c9d722306d84f997))
* showcase the simple Docker Compose deployment ([#862](https://github.com/boadij/pi-herdsman/issues/862)) ([1b4232f](https://github.com/boadij/pi-herdsman/commit/1b4232f0c093f7f335f6f85a73fe64f48b5bacef))


### CI

* enforce TypeScript and warning-free lint ([#837](https://github.com/boadij/pi-herdsman/issues/837)) ([062c09c](https://github.com/boadij/pi-herdsman/commit/062c09cd2c0cb9db74b2c50448be9f4094608825))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.3 ([#839](https://github.com/boadij/pi-herdsman/issues/839)) ([25786f2](https://github.com/boadij/pi-herdsman/commit/25786f277a72abe59085a717b62d78f079040b8c))

## [0.40.0](https://github.com/boadij/pi-herdsman/compare/v0.39.0...v0.40.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **config:** standardize coordinator profile directories ([#821](https://github.com/boadij/pi-herdsman/issues/821))

### Features

* **agents:** bundle validator and enable PowerShell for executors ([#817](https://github.com/boadij/pi-herdsman/issues/817)) ([a04e7a4](https://github.com/boadij/pi-herdsman/commit/a04e7a496906371616910d9a83950a813292bd63))
* **agent:** support semantic result continuation ([#824](https://github.com/boadij/pi-herdsman/issues/824)) ([eaa13e7](https://github.com/boadij/pi-herdsman/commit/eaa13e7864074fbb4ce4116578f87b4bc9731319))
* **config:** edit settings in their owning definition scope ([#820](https://github.com/boadij/pi-herdsman/issues/820)) ([32da2ed](https://github.com/boadij/pi-herdsman/commit/32da2ed8c4b66c0b7c433a9192155d18871a7d71))
* **config:** support private repository definitions across worktrees ([#815](https://github.com/boadij/pi-herdsman/issues/815)) ([9b3fe4e](https://github.com/boadij/pi-herdsman/commit/9b3fe4e799ed8a8e59e7098d95a09198c1618d8d))


### Fixes

* **ci:** temporarily extend Windows suite deadline ([#827](https://github.com/boadij/pi-herdsman/issues/827)) ([499cda1](https://github.com/boadij/pi-herdsman/commit/499cda13ec82a4aff3927e13eb1e37cb1bdf2044))
* **lifecycle:** make hierarchical shutdown reliable ([#823](https://github.com/boadij/pi-herdsman/issues/823)) ([3892336](https://github.com/boadij/pi-herdsman/commit/38923363359fe109cf0803d6b852a100484ea097))
* **manager:** prevent redundant resume instructions ([#828](https://github.com/boadij/pi-herdsman/issues/828)) ([4a82f12](https://github.com/boadij/pi-herdsman/commit/4a82f122c606c86ebd16a2e0219b4bc18330ad90))
* **manager:** scope resume topology revalidation to verified checkout ([#831](https://github.com/boadij/pi-herdsman/issues/831)) ([03f3c53](https://github.com/boadij/pi-herdsman/commit/03f3c5367c85dc02a579d172eb840a33d6dbdc55)), closes [#830](https://github.com/boadij/pi-herdsman/issues/830)


### Refactoring

* **config:** standardize coordinator profile directories ([#821](https://github.com/boadij/pi-herdsman/issues/821)) ([08a140c](https://github.com/boadij/pi-herdsman/commit/08a140c1789a075a2bbf8a5a5f90a3423115014d)), closes [#734](https://github.com/boadij/pi-herdsman/issues/734)


### Tests

* **ci:** add Windows startup timing diagnostics ([#825](https://github.com/boadij/pi-herdsman/issues/825)) ([53c8af4](https://github.com/boadij/pi-herdsman/commit/53c8af415f6ddfd5e1b9548f2061d5f235fc26b0))
* **supervision:** release deferred Git sample on abort ([#829](https://github.com/boadij/pi-herdsman/issues/829)) ([bcab33e](https://github.com/boadij/pi-herdsman/commit/bcab33e02a9035453287ffbaae2d39f977060062))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.1 ([#818](https://github.com/boadij/pi-herdsman/issues/818)) ([8ad2a66](https://github.com/boadij/pi-herdsman/commit/8ad2a662e36e9fad7e69c61768a6933f7a352177))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.2 ([#826](https://github.com/boadij/pi-herdsman/issues/826)) ([cb0057b](https://github.com/boadij/pi-herdsman/commit/cb0057b9ffe624bab918f680a6ce699d3fa49be6))

## [0.39.0](https://github.com/boadij/pi-herdsman/compare/v0.38.1...v0.39.0) (2026-11-04)


### ⚠ BREAKING CHANGES

* **config:** prioritize trusted project definition overlays ([#813](https://github.com/boadij/pi-herdsman/issues/813))
* **manager:** require instructions when resuming work ([#804](https://github.com/boadij/pi-herdsman/issues/804))

### Features

* **manager:** require instructions when resuming work ([#804](https://github.com/boadij/pi-herdsman/issues/804)) ([bda3c3f](https://github.com/boadij/pi-herdsman/commit/bda3c3f1910f68bcad8a828ee4979688c208fd2e))
* **manager:** support evidence handoffs in resume_work ([#810](https://github.com/boadij/pi-herdsman/issues/810)) ([0ba2d9c](https://github.com/boadij/pi-herdsman/commit/0ba2d9c7d0435ee529c1944f95a72459578888a4))
* **ui:** place paused Manager work last ([#808](https://github.com/boadij/pi-herdsman/issues/808)) ([9d152ba](https://github.com/boadij/pi-herdsman/commit/9d152ba1aeac063b1f4ebece4ce8a814f13ef3eb))


### Fixes

* **ci:** use native Herdr startup in peer federation smoke ([#796](https://github.com/boadij/pi-herdsman/issues/796)) ([62628eb](https://github.com/boadij/pi-herdsman/commit/62628eb95d7d0427cdb1c97b734aa102ed1d524f))
* **ui:** prioritize Manager Git diffs on narrow screens ([#800](https://github.com/boadij/pi-herdsman/issues/800)) ([75be9c5](https://github.com/boadij/pi-herdsman/commit/75be9c5cf6c8e82a7ce0cce31fb4a68735d3fd08))


### Refactoring

* **config:** prioritize trusted project definition overlays ([#813](https://github.com/boadij/pi-herdsman/issues/813)) ([4c14646](https://github.com/boadij/pi-herdsman/commit/4c1464602551ea709c2f13fb123b81d97a829815))


### Documentation

* **readme:** clarify federated peer communication status ([#799](https://github.com/boadij/pi-herdsman/issues/799)) ([c57e147](https://github.com/boadij/pi-herdsman/commit/c57e14749a297e666c4ecf34b277200ca95aad88))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.11.0 ([#809](https://github.com/boadij/pi-herdsman/issues/809)) ([fc7ba70](https://github.com/boadij/pi-herdsman/commit/fc7ba7040bdfc229d792d5fe25b11eb23ed21d4c))

## [0.38.1](https://github.com/boadij/pi-herdsman/compare/v0.38.0...v0.38.1) (2026-11-03)


### Fixes

* preserve inherited tools across order-preserving projections ([#792](https://github.com/boadij/pi-herdsman/issues/792)) ([98c9d98](https://github.com/boadij/pi-herdsman/commit/98c9d9875d5cae006ccf24177b1d2638f0c5aee5))


### Tests

* remove redundant and self-referential checks ([#793](https://github.com/boadij/pi-herdsman/issues/793)) ([6f51a42](https://github.com/boadij/pi-herdsman/commit/6f51a424de2e4cd8510e77212be6111242d2f69e))

## [0.38.0](https://github.com/boadij/pi-herdsman/compare/v0.37.0...v0.38.0) (2026-11-02)


### Features

* **config:** support Agent allowlists across all delegating roles ([#762](https://github.com/boadij/pi-herdsman/issues/762)) ([3998ea9](https://github.com/boadij/pi-herdsman/commit/3998ea9eb0f55f469ecb2d8cdd1a56af53a9423a))
* **delegation:** guide semantic naming and specialist selection ([#767](https://github.com/boadij/pi-herdsman/issues/767)) ([7921d72](https://github.com/boadij/pi-herdsman/commit/7921d7220f25a816d7b9d4f7a9308cabc8cbb287)), closes [#766](https://github.com/boadij/pi-herdsman/issues/766)
* **evidence:** allow verified Manager access to project evidence ([#773](https://github.com/boadij/pi-herdsman/issues/773)) ([66c7613](https://github.com/boadij/pi-herdsman/commit/66c76135367fcc0d408eaa690fb845327ecb9a56))
* **ui:** configure ambient status widget row limit ([#768](https://github.com/boadij/pi-herdsman/issues/768)) ([e4a0860](https://github.com/boadij/pi-herdsman/commit/e4a0860a7463dcaaf5091749227ef5e893d08f42))
* **ui:** enable fuzzy filtering in every Herdsman menu ([#772](https://github.com/boadij/pi-herdsman/issues/772)) ([1634e13](https://github.com/boadij/pi-herdsman/commit/1634e13fe56b299b10a41896d8979509a17f868b))
* **ui:** show owned Agents in supervisor status widgets ([#758](https://github.com/boadij/pi-herdsman/issues/758)) ([3a95c58](https://github.com/boadij/pi-herdsman/commit/3a95c58d3d74c0d20fb8342b83f347b3343d2999))
* **ui:** show PR-comparable Manager Git totals ([#775](https://github.com/boadij/pi-herdsman/issues/775)) ([9402a89](https://github.com/boadij/pi-herdsman/commit/9402a89a5b79f50492cc9ef3715a4da0e39a379c))


### Fixes

* **agent:** identify Manager and Chief root owners ([#786](https://github.com/boadij/pi-herdsman/issues/786)) ([23dd003](https://github.com/boadij/pi-herdsman/commit/23dd003817dfd19be35272418f3ecaae1c6ac920)), closes [#782](https://github.com/boadij/pi-herdsman/issues/782)
* **agent:** require explicit managed-agent startup outcomes ([#769](https://github.com/boadij/pi-herdsman/issues/769)) ([fc3ddc5](https://github.com/boadij/pi-herdsman/commit/fc3ddc5de78743470aaa1e0eb82d4c5d8d1a3092))
* align lead identity host composition contract ([#778](https://github.com/boadij/pi-herdsman/issues/778)) ([17441f9](https://github.com/boadij/pi-herdsman/commit/17441f93b4dd6826586a238a7cb03493c1c1eaa4))
* import result binding from storage ([#787](https://github.com/boadij/pi-herdsman/issues/787)) ([9a83441](https://github.com/boadij/pi-herdsman/commit/9a83441dc258768fe29cba5ce64d1dc863c05041))
* **lead:** narrow remote peer source handling ([#749](https://github.com/boadij/pi-herdsman/issues/749)) ([3c0bdbe](https://github.com/boadij/pi-herdsman/commit/3c0bdbe7e57778ee51db2d0a473eb598582fa1fc))
* **lock:** preserve publication outcome on cleanup failure ([#751](https://github.com/boadij/pi-herdsman/issues/751)) ([fa6476a](https://github.com/boadij/pi-herdsman/commit/fa6476a17734ba574c8dc9b1d9e817a5aa908b10))
* narrow verified evidence snapshot type ([#779](https://github.com/boadij/pi-herdsman/issues/779)) ([9f8a784](https://github.com/boadij/pi-herdsman/commit/9f8a78437a3e919b6cc722d2a32bd10f7ae98443))
* **peer-bridge:** validate recovered attachment evidence ([#750](https://github.com/boadij/pi-herdsman/issues/750)) ([aeb67e9](https://github.com/boadij/pi-herdsman/commit/aeb67e90a9a03cdbe561b793a2e0edbc88f7b8e8))
* preserve primary errors during temporary cleanup ([#784](https://github.com/boadij/pi-herdsman/issues/784)) ([1d6ea6d](https://github.com/boadij/pi-herdsman/commit/1d6ea6d32dd898ee242364039a17dc234ce7cd61))
* **storage:** preserve snapshot outcomes on cleanup failure ([#754](https://github.com/boadij/pi-herdsman/issues/754)) ([ad0bc9e](https://github.com/boadij/pi-herdsman/commit/ad0bc9e958a0eea7aec9cbdcd6f282ad1cb69330))
* **supervision:** scope Manager staff verification to exact recipients ([#764](https://github.com/boadij/pi-herdsman/issues/764)) ([1f5adf6](https://github.com/boadij/pi-herdsman/commit/1f5adf6f9f6f03bccd3851b71a160354374e7cda))
* **ui:** decouple supervision overview from profile refresh ([#763](https://github.com/boadij/pi-herdsman/issues/763)) ([c2d57f5](https://github.com/boadij/pi-herdsman/commit/c2d57f5fc9f882b4878992c2c7c63e6dccb94497)), closes [#761](https://github.com/boadij/pi-herdsman/issues/761)
* **ui:** right-align Manager Git diff summaries ([#771](https://github.com/boadij/pi-herdsman/issues/771)) ([e49ed45](https://github.com/boadij/pi-herdsman/commit/e49ed454f2fdf3d55795c7434f90b5517854bc40))
* **ui:** simplify and color Manager Git statistics ([#776](https://github.com/boadij/pi-herdsman/issues/776)) ([69115ef](https://github.com/boadij/pi-herdsman/commit/69115efd507c7060ab022ac9fe6279265d835ac4))
* use initialized lead runtime state ([#783](https://github.com/boadij/pi-herdsman/issues/783)) ([70928aa](https://github.com/boadij/pi-herdsman/commit/70928aaebaff60aa06e19c4fb6672054df936662))


### Documentation

* clarify project maturity and roadmap in README ([#777](https://github.com/boadij/pi-herdsman/issues/777)) ([b1ac1d0](https://github.com/boadij/pi-herdsman/commit/b1ac1d0490fb528c1480d5882a517ea174b13a50))


### Tests

* **smoke:** exercise ordinary readiness pane threshold ([#780](https://github.com/boadij/pi-herdsman/issues/780)) ([950cbbc](https://github.com/boadij/pi-herdsman/commit/950cbbc282061336ef9e13053a6fafcdb1b859a9))


### Other Changes

* **runtime:** adopt Pi 1.5.0 ([#789](https://github.com/boadij/pi-herdsman/issues/789)) ([b9b5de4](https://github.com/boadij/pi-herdsman/commit/b9b5de4f78e7aeeb4a53e9960cbccc85526fe7ad))

## [0.37.0](https://github.com/boadij/pi-herdsman/compare/v0.36.3...v0.37.0) (2026-11-01)


### Features

* **coordination:** distinguish managed Lead handoff semantics ([#724](https://github.com/boadij/pi-herdsman/issues/724)) ([ae49626](https://github.com/boadij/pi-herdsman/commit/ae496260ba89d5bef7fc37f65583cd03da0dbca4))
* **ui:** compact ambient status indicators ([#744](https://github.com/boadij/pi-herdsman/issues/744)) ([bd589d9](https://github.com/boadij/pi-herdsman/commit/bd589d9949a7677e2e85adcaa51b1e7d4f91cac8))
* **ui:** measure Manager worktree progress from stable baselines ([#732](https://github.com/boadij/pi-herdsman/issues/732)) ([84edd2e](https://github.com/boadij/pi-herdsman/commit/84edd2eb5c4d6597bd31cbf861593ca14f996372))
* **ui:** show compact Git changes in Manager status ([#728](https://github.com/boadij/pi-herdsman/issues/728)) ([dfc4a86](https://github.com/boadij/pi-herdsman/commit/dfc4a862538447148d6510037801b71101f36162))


### Fixes

* **lead:** align transition host contracts ([38e6857](https://github.com/boadij/pi-herdsman/commit/38e6857adf737df12ff28aeb7dfdacc62042fbc7))
* **lead:** clean stale peer inbox across worktree scopes ([#736](https://github.com/boadij/pi-herdsman/issues/736)) ([d4adcb1](https://github.com/boadij/pi-herdsman/commit/d4adcb1fe204f6f4753f050a574b974c2770af52))
* **lead:** complete project host contract ([#737](https://github.com/boadij/pi-herdsman/issues/737)) ([3deb13f](https://github.com/boadij/pi-herdsman/commit/3deb13f1328b9acd2e1f97921bab6c0d5a2c2f4b))
* **lead:** narrow project message actions ([#741](https://github.com/boadij/pi-herdsman/issues/741)) ([2f49503](https://github.com/boadij/pi-herdsman/commit/2f495037a7b96851302a38cca567de1aa95209be))
* **lead:** preserve herd settlement across reload ([#716](https://github.com/boadij/pi-herdsman/issues/716)) ([3f18048](https://github.com/boadij/pi-herdsman/commit/3f180483db327bdde7107814751a1fdfa7985e83))
* **lead:** prevent false restoration reports and simplify recovery ([#730](https://github.com/boadij/pi-herdsman/issues/730)) ([48f562b](https://github.com/boadij/pi-herdsman/commit/48f562bf3c5c7e3e32e58f7916153e147575a055))
* **lead:** type peer runtime hosts as factories ([#739](https://github.com/boadij/pi-herdsman/issues/739)) ([eca8c2b](https://github.com/boadij/pi-herdsman/commit/eca8c2b7798ee371bc1ce3b6ed664d630f3ccfd6))
* **lead:** validate peer presence before delivery ([#733](https://github.com/boadij/pi-herdsman/issues/733)) ([ffeeab0](https://github.com/boadij/pi-herdsman/commit/ffeeab0fcb13bc6ee008a54f5bb9fad13d35d83f))
* **supervision:** type Chief inbox path results ([#740](https://github.com/boadij/pi-herdsman/issues/740)) ([6627043](https://github.com/boadij/pi-herdsman/commit/6627043f916f381fc13b3d398f7e3dd07cdf1e35))
* **types:** preserve tool registration literals ([#743](https://github.com/boadij/pi-herdsman/issues/743)) ([cf8b591](https://github.com/boadij/pi-herdsman/commit/cf8b591ef344a2fa562b074ac7d1db1e2c527aa1))
* **ui:** improve ambient status count spacing ([#746](https://github.com/boadij/pi-herdsman/issues/746)) ([aaf7c48](https://github.com/boadij/pi-herdsman/commit/aaf7c48b42e9c702f7025e0ec89dcba1e98c3664))


### Performance

* **coordination:** skip empty Manager project-message scans ([#723](https://github.com/boadij/pi-herdsman/issues/723)) ([ec0c267](https://github.com/boadij/pi-herdsman/commit/ec0c2678a98ba6103e9376e64185c6c8ed8e9334))
* **peer:** avoid redundant local inventory scans ([#718](https://github.com/boadij/pi-herdsman/issues/718)) ([1cf7487](https://github.com/boadij/pi-herdsman/commit/1cf748793204f9e46fb14e7763fa61de2ed3c702))


### Documentation

* document protected main workflow for agents ([#726](https://github.com/boadij/pi-herdsman/issues/726)) ([feb908e](https://github.com/boadij/pi-herdsman/commit/feb908e601e0cb6e435cc39b8b71f0ae4c573573))


### CI

* skip post-merge validation on main ([#727](https://github.com/boadij/pi-herdsman/issues/727)) ([a6ffa8b](https://github.com/boadij/pi-herdsman/commit/a6ffa8b1b95f85d264a1102558f593bfcb642ef8))


### Other Changes

* add minimal TypeScript baseline ([#720](https://github.com/boadij/pi-herdsman/issues/720)) ([4d92b11](https://github.com/boadij/pi-herdsman/commit/4d92b1158246d5901254ad14346de9077a5c8111))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.25 ([#717](https://github.com/boadij/pi-herdsman/issues/717)) ([0cecf63](https://github.com/boadij/pi-herdsman/commit/0cecf63990101f66f21afb3fccb840bd42f0099a))
* **tooling:** derive Node compatibility from package engines ([#729](https://github.com/boadij/pi-herdsman/issues/729)) ([b3aaf4d](https://github.com/boadij/pi-herdsman/commit/b3aaf4daa2c223d77a32d6b1a3c575aa9316d985))

## [0.36.3](https://github.com/boadij/pi-herdsman/compare/v0.36.2...v0.36.3) (2026-10-31)


### Fixes

* **agent:** make results accessible within verified ownership trees ([#710](https://github.com/boadij/pi-herdsman/issues/710)) ([fc4a94b](https://github.com/boadij/pi-herdsman/commit/fc4a94be82229e3e785e4be822d5382dcf3fe99a))
* **manager:** preserve managed Lead authority across branch switches ([#708](https://github.com/boadij/pi-herdsman/issues/708)) ([b59d3ca](https://github.com/boadij/pi-herdsman/commit/b59d3ca16ad775b5e37438ba084bc1989466527a))
* **supervision:** reuse verified Manager discovery across Leads ([#711](https://github.com/boadij/pi-herdsman/issues/711)) ([6d559bc](https://github.com/boadij/pi-herdsman/commit/6d559bc6f84162ec00a8ad8411433af9ac18a72f))

## [0.36.2](https://github.com/boadij/pi-herdsman/compare/v0.36.1...v0.36.2) (2026-10-30)


### Fixes

* **coordination:** prevent circular waits across managed work ([#698](https://github.com/boadij/pi-herdsman/issues/698)) ([48bfd0a](https://github.com/boadij/pi-herdsman/commit/48bfd0a9fdadce6a17014e5b65fe24dbcc57d9a6)), closes [#692](https://github.com/boadij/pi-herdsman/issues/692)
* **manager:** preserve live work state across build mismatches ([#687](https://github.com/boadij/pi-herdsman/issues/687)) ([c7fe051](https://github.com/boadij/pi-herdsman/commit/c7fe0516dfe4c99db84cdddc0e2560c4502cfedc))
* **recovery:** fail closed on native managed-Agent session restore ([#702](https://github.com/boadij/pi-herdsman/issues/702)) ([2bd2e85](https://github.com/boadij/pi-herdsman/commit/2bd2e856af37950fc98f1f303fe020bb2c3b055e)), closes [#690](https://github.com/boadij/pi-herdsman/issues/690)
* **recovery:** keep assigned work progressing when Agent state is unresolved ([#695](https://github.com/boadij/pi-herdsman/issues/695)) ([b02af5b](https://github.com/boadij/pi-herdsman/commit/b02af5b35dc3950f6fd3d444fc5d9ee3f544b2f6))
* **supervision:** stabilize Manager staff discovery and recovery ([#697](https://github.com/boadij/pi-herdsman/issues/697)) ([5a0ca67](https://github.com/boadij/pi-herdsman/commit/5a0ca67fb5d88f2710c19dca7d5d26e2fd74ca6c))
* **ui:** allow verified focus across Herdsman builds ([#689](https://github.com/boadij/pi-herdsman/issues/689)) ([b28d5fe](https://github.com/boadij/pi-herdsman/commit/b28d5fea429ca0e00f97ed4fefd77374dd5dd94d))


### Performance

* **ci:** scope validation by affected repository surfaces ([#700](https://github.com/boadij/pi-herdsman/issues/700)) ([78f4af0](https://github.com/boadij/pi-herdsman/commit/78f4af0c593180033f905374165dc0b6fecbfe90))


### Refactoring

* **lead:** extract command runtime ([#680](https://github.com/boadij/pi-herdsman/issues/680)) ([26343d8](https://github.com/boadij/pi-herdsman/commit/26343d84a787091b3ee277a49865d42097fefffe))
* **lead:** extract coordination runtime ([#683](https://github.com/boadij/pi-herdsman/issues/683)) ([a00abf8](https://github.com/boadij/pi-herdsman/commit/a00abf88ed7dc5bffb02edbeaeb0be4b4934f082))
* **lead:** extract managed work runtime ([#682](https://github.com/boadij/pi-herdsman/issues/682)) ([98d8f1c](https://github.com/boadij/pi-herdsman/commit/98d8f1c634cdc5e53614ba7c77fc1e44f2bb6c82))


### Documentation

* **agentic-system-audit:** clarify evidence and verdict boundaries ([#699](https://github.com/boadij/pi-herdsman/issues/699)) ([ea0a506](https://github.com/boadij/pi-herdsman/commit/ea0a5067cbd9cce9d37210bafef6a8576889f6e6))


### Tests

* **ci:** identify lifecycle wait failure stages ([#684](https://github.com/boadij/pi-herdsman/issues/684)) ([8a21567](https://github.com/boadij/pi-herdsman/commit/8a21567941b47cec386874dadb7789cbf827f63f))
* escape preview regex in PowerShell fixture ([#704](https://github.com/boadij/pi-herdsman/issues/704)) ([a49e38d](https://github.com/boadij/pi-herdsman/commit/a49e38d5cf58accb1d0a1e02d60585dcfc4dd6c4))
* guard recovery status call access ([#703](https://github.com/boadij/pi-herdsman/issues/703)) ([5482f18](https://github.com/boadij/pi-herdsman/commit/5482f185a4ac5f8d3211999f69b72d9bfa83784b))
* remove dead controller-api gate fixture ([#705](https://github.com/boadij/pi-herdsman/issues/705)) ([d005a26](https://github.com/boadij/pi-herdsman/commit/d005a262243ba65ac921f25c07964c1e1d783ab6))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.24 ([#696](https://github.com/boadij/pi-herdsman/issues/696)) ([19e431b](https://github.com/boadij/pi-herdsman/commit/19e431babb3dcf8bec0df89e410f3727a04b1f64))
* **tooling:** add Oxlint lint command ([#701](https://github.com/boadij/pi-herdsman/issues/701)) ([846c0fe](https://github.com/boadij/pi-herdsman/commit/846c0fed48657da8a7330d900f9d1ae761fda4ca))

## [0.36.1](https://github.com/boadij/pi-herdsman/compare/v0.36.0...v0.36.1) (2026-10-29)


### Fixes

* **status:** refresh Lead widget after profile initialization ([244ca57](https://github.com/boadij/pi-herdsman/commit/244ca577995358048360b306be2fee7b84775118)), closes [#677](https://github.com/boadij/pi-herdsman/issues/677)


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.23 ([#676](https://github.com/boadij/pi-herdsman/issues/676)) ([d262631](https://github.com/boadij/pi-herdsman/commit/d2626315c88cfa904ef3641993f9d0cad3535c15))

## [0.36.0](https://github.com/boadij/pi-herdsman/compare/v0.35.0...v0.36.0) (2026-10-29)


### ⚠ BREAKING CHANGES

* **coordination:** use stable coordinator targets ([#664](https://github.com/boadij/pi-herdsman/issues/664))
* **config:** separate Agent definitions from role profiles ([#660](https://github.com/boadij/pi-herdsman/issues/660))
* **coordination:** address assigned Leads by branch ([#658](https://github.com/boadij/pi-herdsman/issues/658))

### Features

* **container:** enable persistent native Pi extension updates ([#659](https://github.com/boadij/pi-herdsman/issues/659)) ([f5e8f75](https://github.com/boadij/pi-herdsman/commit/f5e8f753d78f72c28acd84b188a477b44d60bb6e))
* **coordination:** address assigned Leads by branch ([#658](https://github.com/boadij/pi-herdsman/issues/658)) ([3fedaac](https://github.com/boadij/pi-herdsman/commit/3fedaacab0853c637ac941fdb46ce7c6014bd557))
* **coordination:** use stable coordinator targets ([#664](https://github.com/boadij/pi-herdsman/issues/664)) ([7a33ca4](https://github.com/boadij/pi-herdsman/commit/7a33ca4fbc69b08f25357985d9ed1cfc6b8f079f)), closes [#203](https://github.com/boadij/pi-herdsman/issues/203)
* **evidence:** inherit managed Agent work assignments ([#672](https://github.com/boadij/pi-herdsman/issues/672)) ([717d243](https://github.com/boadij/pi-herdsman/commit/717d24343da1d3a930de280fc0c71e261ed2444a)), closes [#671](https://github.com/boadij/pi-herdsman/issues/671)


### Fixes

* **coordination:** clarify result handoffs and deduplicate guidance ([#667](https://github.com/boadij/pi-herdsman/issues/667)) ([251528c](https://github.com/boadij/pi-herdsman/commit/251528c762148beab8a296cf3f9c9c49ed15bc8a))
* **herdr:** recognize Windows extended repository paths ([#663](https://github.com/boadij/pi-herdsman/issues/663)) ([5054452](https://github.com/boadij/pi-herdsman/commit/505445234a745720ba134b0651e4fef63a1871d1))
* **peer:** clarify peer discovery and message identity ([2cfb97f](https://github.com/boadij/pi-herdsman/commit/2cfb97f8211f317a561c579389e39d74697a73c1)), closes [#669](https://github.com/boadij/pi-herdsman/issues/669)


### Refactoring

* **config:** separate Agent definitions from role profiles ([#660](https://github.com/boadij/pi-herdsman/issues/660)) ([969a58d](https://github.com/boadij/pi-herdsman/commit/969a58dca83339d9518c7d997f2d8feb4be9c942))


### Tests

* **ci:** identify unfinished Windows test workers at timeout ([#673](https://github.com/boadij/pi-herdsman/issues/673)) ([ae11daf](https://github.com/boadij/pi-herdsman/commit/ae11daf0177283b5ce71646c558cfe45f10df114))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.22 ([#668](https://github.com/boadij/pi-herdsman/issues/668)) ([a6619c6](https://github.com/boadij/pi-herdsman/commit/a6619c6d42eb5ae3683273304f7de3f3637b14b2))
* **deps:** update node.js to v26.13.0 ([#674](https://github.com/boadij/pi-herdsman/issues/674)) ([e706feb](https://github.com/boadij/pi-herdsman/commit/e706feb68a25bfdb3b9aad0655e2795b9f2dffc0))
* **deps:** update tailscale/tailscale docker tag to v1.104.4 ([#665](https://github.com/boadij/pi-herdsman/issues/665)) ([3bf8b00](https://github.com/boadij/pi-herdsman/commit/3bf8b0044513f8d6f8fb35aa9b794eb03492bfdf))

## [0.35.0](https://github.com/boadij/pi-herdsman/compare/v0.34.1...v0.35.0) (2026-10-28)


### ⚠ BREAKING CHANGES

* clarify project and work assignment semantics ([#657](https://github.com/boadij/pi-herdsman/issues/657))

### Fixes

* **peer:** explain remote discovery failures and build mismatches ([#651](https://github.com/boadij/pi-herdsman/issues/651)) ([e75e28e](https://github.com/boadij/pi-herdsman/commit/e75e28ed9fa796a1b6ec10c3905cc150068caac9)), closes [#644](https://github.com/boadij/pi-herdsman/issues/644)
* **smoke:** wait for core session PID observations ([#648](https://github.com/boadij/pi-herdsman/issues/648)) ([d0bb1a8](https://github.com/boadij/pi-herdsman/commit/d0bb1a8772f7ab4b08b8d4e57941bcb5512593c6)), closes [#646](https://github.com/boadij/pi-herdsman/issues/646)
* **ui:** enable navigation from truncated Manager branches ([#655](https://github.com/boadij/pi-herdsman/issues/655)) ([d470043](https://github.com/boadij/pi-herdsman/commit/d470043c37a1735c6df6397326e4d20cba26fe56))


### Refactoring

* clarify project and work assignment semantics ([#657](https://github.com/boadij/pi-herdsman/issues/657)) ([2b78e1b](https://github.com/boadij/pi-herdsman/commit/2b78e1b7b4a62240f7be881ab066be4cefbee612))


### Tests

* **agent:** defer independent result eligibility ([#647](https://github.com/boadij/pi-herdsman/issues/647)) ([#649](https://github.com/boadij/pi-herdsman/issues/649)) ([67fa938](https://github.com/boadij/pi-herdsman/commit/67fa938bac1edfa8830e4808fa35dd89b29d29f6))
* label Manager activation wait failures ([#650](https://github.com/boadij/pi-herdsman/issues/650)) ([a051a72](https://github.com/boadij/pi-herdsman/commit/a051a72e93fdbda6ae79a61ab2751979a76c1f57)), closes [#634](https://github.com/boadij/pi-herdsman/issues/634)

## [0.34.1](https://github.com/boadij/pi-herdsman/compare/v0.34.0...v0.34.1) (2026-10-28)


### Fixes

* **agent:** forward explicit nested result evidence on completion ([#642](https://github.com/boadij/pi-herdsman/issues/642)) ([d80df03](https://github.com/boadij/pi-herdsman/commit/d80df037a0d6a5ada09d3602b5e6fe39a696089f))
* **manager:** resolve repository and Manager authority independently of workspace order ([#638](https://github.com/boadij/pi-herdsman/issues/638)) ([e766992](https://github.com/boadij/pi-herdsman/commit/e766992d5627d170a4c56942e9531a61e3988400))
* **ui:** unify status lifecycle and freshness presentation ([#641](https://github.com/boadij/pi-herdsman/issues/641)) ([066c155](https://github.com/boadij/pi-herdsman/commit/066c155c4eafd6b60647d0ba6d92e041bc77c687))

## [0.34.0](https://github.com/boadij/pi-herdsman/compare/v0.33.1...v0.34.0) (2026-10-27)


### Features

* **manager:** initialize Git repositories on explicit activation ([#609](https://github.com/boadij/pi-herdsman/issues/609)) ([ac878e9](https://github.com/boadij/pi-herdsman/commit/ac878e9f2084848818db383214eaa49e2131b352))


### Fixes

* **agent:** preserve continuation after verified stop ([#620](https://github.com/boadij/pi-herdsman/issues/620)) ([9df5180](https://github.com/boadij/pi-herdsman/commit/9df518042ed7d57c3c5fd04308a0f091f7067a6b))
* **coordination:** clarify lifecycle tool contracts and results ([#623](https://github.com/boadij/pi-herdsman/issues/623)) ([87542da](https://github.com/boadij/pi-herdsman/commit/87542daf05cff4c79b3960ba71315cb7cfa4ec37))
* **coordination:** clarify supervisor and peer messaging ([#627](https://github.com/boadij/pi-herdsman/issues/627)) ([0ee23c3](https://github.com/boadij/pi-herdsman/commit/0ee23c393f0441a68d0add87772ec8cbe9da07bd))
* **manager:** allow safe legacy orphan retirement ([#628](https://github.com/boadij/pi-herdsman/issues/628)) ([1afcab3](https://github.com/boadij/pi-herdsman/commit/1afcab376e8c67ae4155ce630b35c242f0237628))
* **manager:** default new Git bootstrap repositories to main ([#629](https://github.com/boadij/pi-herdsman/issues/629)) ([5869bea](https://github.com/boadij/pi-herdsman/commit/5869bea6168fdfecb8df75c2fdbf609aacacedbd))
* **manager:** retire failed-start project assignments safely ([#617](https://github.com/boadij/pi-herdsman/issues/617)) ([5df49d7](https://github.com/boadij/pi-herdsman/commit/5df49d72cfdeec3a101c501353e3207ad3c9873a))
* **supervision:** wait for project assignment authority ([#624](https://github.com/boadij/pi-herdsman/issues/624)) ([87c2ecb](https://github.com/boadij/pi-herdsman/commit/87c2ecb90c4767b0e311bd0576087dd9444c10df))


### Refactoring

* **test:** eliminate redundant suite coverage and fixtures ([#631](https://github.com/boadij/pi-herdsman/issues/631)) ([f8fc67b](https://github.com/boadij/pi-herdsman/commit/f8fc67b7583a239c2df90662a755e9fca41f302e)), closes [#630](https://github.com/boadij/pi-herdsman/issues/630)


### Documentation

* **agents:** clarify capability-based delegation descriptions ([#610](https://github.com/boadij/pi-herdsman/issues/610)) ([40c7534](https://github.com/boadij/pi-herdsman/commit/40c7534d00beb8c47b1a768ff08838091533a78e))


### CI

* use static peer federation job name ([#632](https://github.com/boadij/pi-herdsman/issues/632)) ([51a757c](https://github.com/boadij/pi-herdsman/commit/51a757cfc4676109de7293d75a31de44652e0056))


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.20 ([#626](https://github.com/boadij/pi-herdsman/issues/626)) ([7ce4643](https://github.com/boadij/pi-herdsman/commit/7ce464313a696fbf383e016c0f6c570896f16f0c))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.21 ([#633](https://github.com/boadij/pi-herdsman/issues/633)) ([c3723b4](https://github.com/boadij/pi-herdsman/commit/c3723b40fea944b082fc46b34d6071cb6a5e349f))

## [0.33.1](https://github.com/boadij/pi-herdsman/compare/v0.33.0...v0.33.1) (2026-10-25)


### Fixes

* **coordination:** prefer direct peer collaboration across supervisors ([#597](https://github.com/boadij/pi-herdsman/issues/597)) ([4c87b23](https://github.com/boadij/pi-herdsman/commit/4c87b231598a9f0f7660abd18ce67dadfd43bd90))
* **instructions:** isolate ordinary and managed Lead contracts ([#605](https://github.com/boadij/pi-herdsman/issues/605)) ([c393b54](https://github.com/boadij/pi-herdsman/commit/c393b5415f8a262b35b678c9d4d9d01482348ef8))
* **lead:** serialize project authority with delegation publication ([#601](https://github.com/boadij/pi-herdsman/issues/601)) ([121744f](https://github.com/boadij/pi-herdsman/commit/121744f87ff5179c3fa38e8bd4480ccccbc6e95a))
* **lock:** handle concurrent lock retirement during acquisition ([#604](https://github.com/boadij/pi-herdsman/issues/604)) ([c11e92c](https://github.com/boadij/pi-herdsman/commit/c11e92c003cd580c0a2cd3fc715ec9ad996f990e))
* **peer:** require fresh Lead discovery and diagnose send rejection ([#594](https://github.com/boadij/pi-herdsman/issues/594)) ([405395d](https://github.com/boadij/pi-herdsman/commit/405395d9cb39d49b2b0bcd28a2d571fce6bc84ca))
* **smoke:** report failed supervisor handoffs promptly ([#603](https://github.com/boadij/pi-herdsman/issues/603)) ([623c1dc](https://github.com/boadij/pi-herdsman/commit/623c1dc25d16aa38b5d3b059ea23ba4792fad583))
* **supervision:** deduplicate Herdr worktree discovery ([#608](https://github.com/boadij/pi-herdsman/issues/608)) ([c08b4ec](https://github.com/boadij/pi-herdsman/commit/c08b4ecb45e384b83f53e0b3b3bdf286cf9acd71))


### Documentation

* align current coordination and validation guidance ([#600](https://github.com/boadij/pi-herdsman/issues/600)) ([dc75aa3](https://github.com/boadij/pi-herdsman/commit/dc75aa3ff2d3ed1346666485f15d3a26a5112e1e))
* **readme:** restore Pi and herdr orchestration positioning ([#607](https://github.com/boadij/pi-herdsman/issues/607)) ([1066232](https://github.com/boadij/pi-herdsman/commit/10662322fb5a40b533977acd61a9c17ecde58400))

## [0.33.0](https://github.com/boadij/pi-herdsman/compare/v0.32.1...v0.33.0) (2026-10-24)


### Features

* **agent:** prefer context-relevant session continuation ([#569](https://github.com/boadij/pi-herdsman/issues/569)) ([00f8b86](https://github.com/boadij/pi-herdsman/commit/00f8b867408173b47aaa094f2f06d51d469bca76)), closes [#568](https://github.com/boadij/pi-herdsman/issues/568)
* **manager:** integrate managed branches and finalize worktrees ([#575](https://github.com/boadij/pi-herdsman/issues/575)) ([21cb133](https://github.com/boadij/pi-herdsman/commit/21cb1336cab7a140b82bf7e8ff34f28a649640e3))
* **peer:** coordinate Managers across Herdr machines ([#508](https://github.com/boadij/pi-herdsman/issues/508)) ([75924b3](https://github.com/boadij/pi-herdsman/commit/75924b3b1634a8f56a46def0273bf84d66003741))
* **peer:** federate ordinary Leads across Herdr machines ([#573](https://github.com/boadij/pi-herdsman/issues/573)) ([4bba4c7](https://github.com/boadij/pi-herdsman/commit/4bba4c7b24e35e9be072dc8d370a1669f51c4bca))
* **peer:** show reply-only Managers in peer discovery ([#562](https://github.com/boadij/pi-herdsman/issues/562)) ([49b348d](https://github.com/boadij/pi-herdsman/commit/49b348d69ef7ad12d8f67c2e310b713c17177424)), closes [#561](https://github.com/boadij/pi-herdsman/issues/561) [#474](https://github.com/boadij/pi-herdsman/issues/474) [#508](https://github.com/boadij/pi-herdsman/issues/508) [#547](https://github.com/boadij/pi-herdsman/issues/547) [#549](https://github.com/boadij/pi-herdsman/issues/549) [#203](https://github.com/boadij/pi-herdsman/issues/203)


### Fixes

* **agent:** avoid futile continuation of retired sessions ([#553](https://github.com/boadij/pi-herdsman/issues/553)) ([c6e7c23](https://github.com/boadij/pi-herdsman/commit/c6e7c23fd00d5530d9419f612b47c121702bd583))
* **ci:** reconcile npm PR preview lifecycle ([#572](https://github.com/boadij/pi-herdsman/issues/572)) ([b7b29e7](https://github.com/boadij/pi-herdsman/commit/b7b29e7a6396b31948f6c119b241a314e36bf817))
* **ci:** recover incomplete release publication ([#551](https://github.com/boadij/pi-herdsman/issues/551)) ([cdca764](https://github.com/boadij/pi-herdsman/commit/cdca76435106be69b71bb78d979b6a2675ee6977))
* **instructions:** expose the verified active role to the model ([#581](https://github.com/boadij/pi-herdsman/issues/581)) ([073e265](https://github.com/boadij/pi-herdsman/commit/073e2653c6343ffc3492a4e5d9d9fc8b6fa02e08))
* **lock:** prevent false liveness after PID reuse ([#567](https://github.com/boadij/pi-herdsman/issues/567)) ([f5ec2c3](https://github.com/boadij/pi-herdsman/commit/f5ec2c307c919231a43116db368cb3608a33118e))
* **onboarding:** simplify first use and reconcile existing installations ([#558](https://github.com/boadij/pi-herdsman/issues/558)) ([6a946fb](https://github.com/boadij/pi-herdsman/commit/6a946fb6c7cb2a8d4e70726580c06f68e5bbef46))
* **peer:** restore timely unattended Manager replies ([#549](https://github.com/boadij/pi-herdsman/issues/549)) ([893962e](https://github.com/boadij/pi-herdsman/commit/893962e837aa8b066a8830f5515914ba8986d4ea))
* **peer:** show origin identity for reply-only Managers ([#565](https://github.com/boadij/pi-herdsman/issues/565)) ([3435e2f](https://github.com/boadij/pi-herdsman/commit/3435e2f64a0589c66dfa2767ed674aff6c006d68))
* **runtime:** prevent stale presentation callbacks after session replacement ([#580](https://github.com/boadij/pi-herdsman/issues/580)) ([a31b790](https://github.com/boadij/pi-herdsman/commit/a31b79088f70c88cc49accb40e499e3297db33e1))
* **runtime:** remove invalid startup metadata publication ([#585](https://github.com/boadij/pi-herdsman/issues/585)) ([ca2a0a9](https://github.com/boadij/pi-herdsman/commit/ca2a0a9905e451483454ee602aa007a8b9b78175))
* **supervision:** avoid redundant managed Lead completion announcements ([#556](https://github.com/boadij/pi-herdsman/issues/556)) ([cd700af](https://github.com/boadij/pi-herdsman/commit/cd700af1443629b31d8fb584c17db8904fb739df))
* **supervision:** preserve ordinary Lead reporting guidance ([#557](https://github.com/boadij/pi-herdsman/issues/557)) ([12b861c](https://github.com/boadij/pi-herdsman/commit/12b861c3efa9c722c90bd1d7506459b271c0a647))
* **supervision:** surface incompatible staff without granting actions ([#582](https://github.com/boadij/pi-herdsman/issues/582)) ([0e2203d](https://github.com/boadij/pi-herdsman/commit/0e2203d47eb7ec59b2c51289d087a79a8ad8e07a))


### Performance

* **ci:** scope expensive acceptance and consolidate validation ([#592](https://github.com/boadij/pi-herdsman/issues/592)) ([5efdcf5](https://github.com/boadij/pi-herdsman/commit/5efdcf5548cf6de72d47337507805487e276311b)), closes [#590](https://github.com/boadij/pi-herdsman/issues/590)
* **test:** isolate slow startup diagnostics for parallel execution ([#593](https://github.com/boadij/pi-herdsman/issues/593)) ([486d154](https://github.com/boadij/pi-herdsman/commit/486d154f68fd97e2cd2c2668d2c76b475b7f0584))


### Documentation

* protect privacy while preserving attribution ([#554](https://github.com/boadij/pi-herdsman/issues/554)) ([d0135e1](https://github.com/boadij/pi-herdsman/commit/d0135e1c37a667405035191d1f41a963e7c63928))
* require sensitive-data review before publication ([#550](https://github.com/boadij/pi-herdsman/issues/550)) ([d7190bd](https://github.com/boadij/pi-herdsman/commit/d7190bd077429f792c7bd7158c6bdce7a4207bd8))


### Tests

* **ci:** diagnose Windows peer correspondence worker failures ([#560](https://github.com/boadij/pi-herdsman/issues/560)) ([5b95fbc](https://github.com/boadij/pi-herdsman/commit/5b95fbcae48204a92f45f92f45e85b11d8421b32))
* **ci:** stabilize peer authorization checks on Windows ([#546](https://github.com/boadij/pi-herdsman/issues/546)) ([c8a7a5a](https://github.com/boadij/pi-herdsman/commit/c8a7a5ab0d6aad582644b5d182e4cc06aca3cc1e))
* **runtime:** verify malformed Chief coordination diagnostics ([#586](https://github.com/boadij/pi-herdsman/issues/586)) ([0804c3c](https://github.com/boadij/pi-herdsman/commit/0804c3c1d47b14a0fa964f581e20aee21701e3e2)), closes [#584](https://github.com/boadij/pi-herdsman/issues/584)


### Other Changes

* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.18 ([#570](https://github.com/boadij/pi-herdsman/issues/570)) ([a056e64](https://github.com/boadij/pi-herdsman/commit/a056e64b43169c8c2e2dc96c48804fc294f74b8c))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.19 ([#589](https://github.com/boadij/pi-herdsman/issues/589)) ([62af5d2](https://github.com/boadij/pi-herdsman/commit/62af5d250a89e3c3841d4488b416d0ed047399ad))

## [0.32.1](https://github.com/boadij/pi-herdsman/compare/v0.32.0...v0.32.1) (2026-10-22)


### Fixes

* **agent:** preserve accepted assignments during cleanup contention ([#544](https://github.com/boadij/pi-herdsman/issues/544)) ([d95d715](https://github.com/boadij/pi-herdsman/commit/d95d715f6b8d808300d4b30ce7dfc655f1b9c7fe)), closes [#503](https://github.com/boadij/pi-herdsman/issues/503)
* **deps:** exclude Node runtime version updates ([#526](https://github.com/boadij/pi-herdsman/issues/526)) ([3cd1ed8](https://github.com/boadij/pi-herdsman/commit/3cd1ed8946018826f3a091d084b5b6ec675248cf))
* **deps:** match Node runtime by dependency name ([#527](https://github.com/boadij/pi-herdsman/issues/527)) ([8e2196b](https://github.com/boadij/pi-herdsman/commit/8e2196bed14528e44a665088d59d0bf59a2d6a59))
* **deps:** retry npm lockfile generation ([#542](https://github.com/boadij/pi-herdsman/issues/542)) ([a91a87b](https://github.com/boadij/pi-herdsman/commit/a91a87bb35e5bac7d7f5b5a6c07525f825a52659))


### Tests

* **ci:** decouple release assertion from setup-node major version ([#539](https://github.com/boadij/pi-herdsman/issues/539)) ([eefb45e](https://github.com/boadij/pi-herdsman/commit/eefb45eca0c2b1fba128d36ca332f1053c2c2eb0))
* **smoke:** gate Manager handoff on verified Lead provenance ([#528](https://github.com/boadij/pi-herdsman/issues/528)) ([7283128](https://github.com/boadij/pi-herdsman/commit/7283128737d2c32fc6c6e15ae99e3fc1c6b0403e))


### Other Changes

* **deps:** configure Renovate updates ([#523](https://github.com/boadij/pi-herdsman/issues/523)) ([dd146e7](https://github.com/boadij/pi-herdsman/commit/dd146e70e3cfbfb460e4d353b80f4b46cd605dce))
* **deps:** update actions/checkout action to v7 ([#534](https://github.com/boadij/pi-herdsman/issues/534)) ([0b7ca97](https://github.com/boadij/pi-herdsman/commit/0b7ca9701cb073e6aa8a9444351b4a263fb7da2f))
* **deps:** update actions/setup-node action to v7 ([#535](https://github.com/boadij/pi-herdsman/issues/535)) ([957aaf0](https://github.com/boadij/pi-herdsman/commit/957aaf07c86d4d8b229812ab525b1a437e89e944))
* **deps:** update dependency @howaboua/pi-codex-conversion to v4 ([#536](https://github.com/boadij/pi-herdsman/issues/536)) ([ae7f9c6](https://github.com/boadij/pi-herdsman/commit/ae7f9c695189babcbfb70f4c133bb972fd635567))
* **deps:** update dependency typebox to v1.4.3 ([#529](https://github.com/boadij/pi-herdsman/issues/529)) ([aade3ce](https://github.com/boadij/pi-herdsman/commit/aade3ceff58f7e449209acca2a303c3b9beffa32))
* **deps:** update ghcr.io/jdx/mise docker tag to v2026.10.17 ([#530](https://github.com/boadij/pi-herdsman/issues/530)) ([0565079](https://github.com/boadij/pi-herdsman/commit/0565079f7eb96860b870f8adf95d4774750086a2))
* **deps:** update node.js to v26.12.1 ([#532](https://github.com/boadij/pi-herdsman/issues/532)) ([4cbbcb7](https://github.com/boadij/pi-herdsman/commit/4cbbcb709f16a4c8707ea67491e923b01f2df7a9))
* **deps:** update tailscale/tailscale docker tag to v1.104.2 ([#533](https://github.com/boadij/pi-herdsman/issues/533)) ([3cb3ebb](https://github.com/boadij/pi-herdsman/commit/3cb3ebb4583bb558cee1ec0bd6fa4025a5d6c43f))

## [0.32.0](https://github.com/boadij/pi-herdsman/compare/v0.31.1...v0.32.0) (2026-10-22)


### ⚠ BREAKING CHANGES

* **lead:** use dedicated Managed Lead sessions ([#477](https://github.com/boadij/pi-herdsman/issues/477))

### Features

* **evidence:** deliver historical requirements through semantic refs ([#493](https://github.com/boadij/pi-herdsman/issues/493)) ([50e9f81](https://github.com/boadij/pi-herdsman/commit/50e9f815f22fa9b435917ba0459c8666d2e9abc4))
* **evidence:** preserve current batches and report handoff receipts ([#502](https://github.com/boadij/pi-herdsman/issues/502)) ([7064231](https://github.com/boadij/pi-herdsman/commit/7064231fe441d41f4c417c9d95dcc4c075aeb0b5))
* **lead:** use dedicated Managed Lead sessions ([#477](https://github.com/boadij/pi-herdsman/issues/477)) ([ffb8533](https://github.com/boadij/pi-herdsman/commit/ffb8533f1a7d7e557026467eff4003c200fc9fcc))


### Fixes

* **agent:** prevent transient managed authority loss during verification ([#516](https://github.com/boadij/pi-herdsman/issues/516)) ([a29ffd6](https://github.com/boadij/pi-herdsman/commit/a29ffd6d37ec22c064253bd87e2ab3f78cdb8980))
* **agent:** recover interrupted execution and historical continuation ([#501](https://github.com/boadij/pi-herdsman/issues/501)) ([dc6ecf3](https://github.com/boadij/pi-herdsman/commit/dc6ecf3fcb491d4ea7685a9ad73e1fa673e4cc10))
* **manager:** handle delayed worktree removal completion ([#507](https://github.com/boadij/pi-herdsman/issues/507)) ([18fc48d](https://github.com/boadij/pi-herdsman/commit/18fc48df319790b7283c1bda7251295996cacc4a))
* **manager:** make removal approvals durable and accessible ([#520](https://github.com/boadij/pi-herdsman/issues/520)) ([9bd746a](https://github.com/boadij/pi-herdsman/commit/9bd746af4f219ad749563cf6fd9af5b622096c21))
* **manager:** restore actionable removal with project-scoped approval ([#513](https://github.com/boadij/pi-herdsman/issues/513)) ([39ecb1e](https://github.com/boadij/pi-herdsman/commit/39ecb1e32407f37014923d60c4728c221cb24661))
* **manager:** serialize project-assignment lock acquisition ([#491](https://github.com/boadij/pi-herdsman/issues/491)) ([5d5cb0b](https://github.com/boadij/pi-herdsman/commit/5d5cb0b38c2a9b7bcde8623811c8d8a672d0a08f))
* **smoke:** diagnose accepted nested delegation stalls ([#505](https://github.com/boadij/pi-herdsman/issues/505)) ([fbfdd00](https://github.com/boadij/pi-herdsman/commit/fbfdd006e38f8e768b0cfee63e6ef8de63c49176))
* **ui:** restore static indicators and lowercase lead modes ([#514](https://github.com/boadij/pi-herdsman/issues/514)) ([6048398](https://github.com/boadij/pi-herdsman/commit/60483987b9d7611c02fb50488b754a6d277d6322))


### Refactoring

* **prompts:** clarify Manager and managed Lead ownership ([#492](https://github.com/boadij/pi-herdsman/issues/492)) ([7c00506](https://github.com/boadij/pi-herdsman/commit/7c005066b25d2a3a1866e018b92ca8f74163dac7))


### Documentation

* add pull request template ([#521](https://github.com/boadij/pi-herdsman/issues/521)) ([9c669fd](https://github.com/boadij/pi-herdsman/commit/9c669fd57531af7395ada8d032f7b089e11c08db))
* establish positional salience principle for model-facing context ([#494](https://github.com/boadij/pi-herdsman/issues/494)) ([757901d](https://github.com/boadij/pi-herdsman/commit/757901d05ceb96b485f1fd68326ae9e626551688))
* **principles:** minimize model-facing reference burden ([#488](https://github.com/boadij/pi-herdsman/issues/488)) ([3f45b4b](https://github.com/boadij/pi-herdsman/commit/3f45b4b2efe739ad921cbf95ccc1108a1b01e22a))


### Tests

* **ci:** restore Windows suite headroom ([#498](https://github.com/boadij/pi-herdsman/issues/498)) ([a86f21a](https://github.com/boadij/pi-herdsman/commit/a86f21a4ef6d3ff105898b03bd49c8e76ea7bc02)), closes [#497](https://github.com/boadij/pi-herdsman/issues/497)


### Other Changes

* **runtime:** adopt Pi 1.4.0 ([#519](https://github.com/boadij/pi-herdsman/issues/519)) ([cffa319](https://github.com/boadij/pi-herdsman/commit/cffa319d2690b90c13d816d51d2fac1e5c7c930f))

## [0.31.1](https://github.com/boadij/pi-herdsman/compare/v0.31.0...v0.31.1) (2026-10-20)


### Fixes

* **agent:** restore scoped continuation after mailbox cleanup ([#482](https://github.com/boadij/pi-herdsman/issues/482)) ([8df4f2d](https://github.com/boadij/pi-herdsman/commit/8df4f2d4fa91fcbfb645c3abd197e08ecf628f6e))
* **coordination:** deliver complete text evidence within configured limits ([#481](https://github.com/boadij/pi-herdsman/issues/481)) ([cadad11](https://github.com/boadij/pi-herdsman/commit/cadad11fdadd43c4288c7b7518424655dc94c450))
* **lead:** preserve live inherited tools across reconciliation ([#463](https://github.com/boadij/pi-herdsman/issues/463)) ([4aa5a3e](https://github.com/boadij/pi-herdsman/commit/4aa5a3e7a0c7297b0fb0cc73b87d9a593e55efbc))


### Tests

* **ci:** make attachment mutation regression portable ([#485](https://github.com/boadij/pi-herdsman/issues/485)) ([73b33af](https://github.com/boadij/pi-herdsman/commit/73b33af08d37aa461528e299460dd04c877e88ad))

## [0.31.0](https://github.com/boadij/pi-herdsman/compare/v0.30.0...v0.31.0) (2026-10-19)


### Features

* **coordination:** propagate required assignment evidence ([#450](https://github.com/boadij/pi-herdsman/issues/450)) ([c6e6de1](https://github.com/boadij/pi-herdsman/commit/c6e6de170b7bc70d604482b21dfde57c4cd1dee7))
* **ui:** clarify definitions and project settings ([#461](https://github.com/boadij/pi-herdsman/issues/461)) ([9317d78](https://github.com/boadij/pi-herdsman/commit/9317d7809fc6c576fa814cd0f4f51087757623a4))


### Fixes

* **evidence:** name generated assignment notes as Markdown ([#472](https://github.com/boadij/pi-herdsman/issues/472)) ([8749f82](https://github.com/boadij/pi-herdsman/commit/8749f8263e43b12f404720e0def38026581bfd2d))
* **evidence:** restrict project retention to Manager ([#467](https://github.com/boadij/pi-herdsman/issues/467)) ([e6c29e2](https://github.com/boadij/pi-herdsman/commit/e6c29e23e260b737d7018a5a79210e72e870dcf7))
* **evidence:** use Markdown extension for project briefs ([#460](https://github.com/boadij/pi-herdsman/issues/460)) ([801acb1](https://github.com/boadij/pi-herdsman/commit/801acb19a40056238d1324158a9aef2392285d13))
* **manager:** decouple worktree confirmation from coordination ([#475](https://github.com/boadij/pi-herdsman/issues/475)) ([31561eb](https://github.com/boadij/pi-herdsman/commit/31561ebcde9fd00e923dcc13a4e5434ee359e7aa))
* **smoke:** fail fast on failed project delegation ([#456](https://github.com/boadij/pi-herdsman/issues/456)) ([74489b0](https://github.com/boadij/pi-herdsman/commit/74489b06c3c8f5c57c645238ea6e4388f9c67fdd)), closes [#454](https://github.com/boadij/pi-herdsman/issues/454)
* **test:** prevent startup-lock test contamination ([#464](https://github.com/boadij/pi-herdsman/issues/464)) ([717dca7](https://github.com/boadij/pi-herdsman/commit/717dca75603a551152629201782ec6ab20a99c65))
* **ui:** unify Herdsman menu spacing ([#468](https://github.com/boadij/pi-herdsman/issues/468)) ([758af3e](https://github.com/boadij/pi-herdsman/commit/758af3efbb732261c12579a2becf3d80d05dacd8))


### Refactoring

* **instructions:** keep bundled definitions strategy-only ([#473](https://github.com/boadij/pi-herdsman/issues/473)) ([733ca18](https://github.com/boadij/pi-herdsman/commit/733ca18b076fcc6cf12a7cd8c3cc03309b3bcf01))
* **instructions:** preserve tool contracts across role overrides ([#459](https://github.com/boadij/pi-herdsman/issues/459)) ([1dfbaa3](https://github.com/boadij/pi-herdsman/commit/1dfbaa3476dc4b67db338252fcf9ada1a66a0b71))

## [0.30.0](https://github.com/boadij/pi-herdsman/compare/v0.29.0...v0.30.0) (2026-10-18)


### Features

* **config:** support trusted project preference overrides ([#446](https://github.com/boadij/pi-herdsman/issues/446)) ([5189afa](https://github.com/boadij/pi-herdsman/commit/5189afa4741edb3f58670f9f14bff43b5b9933fa))
* **manager:** deliver passive worktree retirement notices ([#436](https://github.com/boadij/pi-herdsman/issues/436)) ([dbbba71](https://github.com/boadij/pi-herdsman/commit/dbbba71a9f4aee1eb2d48c12624dcee5939fa2e0))


### Fixes

* **lock:** prevent stranded locks after interrupted release ([#435](https://github.com/boadij/pi-herdsman/issues/435)) ([31b5b98](https://github.com/boadij/pi-herdsman/commit/31b5b985299f519a9a1921431c8f46a05303b541))
* **manager:** preserve pending handoffs during project retirement ([#434](https://github.com/boadij/pi-herdsman/issues/434)) ([00c05a8](https://github.com/boadij/pi-herdsman/commit/00c05a8fd9de2142c10ed86db3da26bf84850c30))


### Tests

* **smoke:** cover Agent failures and Manager handoff recovery ([#448](https://github.com/boadij/pi-herdsman/issues/448)) ([36ea3f9](https://github.com/boadij/pi-herdsman/commit/36ea3f9f8e78f3fce169d4a8e3f91df397d4aee4))


### Other Changes

* **repo:** add lightweight GitHub issue forms ([#445](https://github.com/boadij/pi-herdsman/issues/445)) ([cf9a62f](https://github.com/boadij/pi-herdsman/commit/cf9a62f45c674271302e594969d3d15be05afa1a)), closes [#443](https://github.com/boadij/pi-herdsman/issues/443)

## [0.29.0](https://github.com/boadij/pi-herdsman/compare/v0.28.0...v0.29.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* **supervision:** unify direct-report capabilities ([#419](https://github.com/boadij/pi-herdsman/issues/419))

### Features

* **supervision:** unify direct-report capabilities ([#419](https://github.com/boadij/pi-herdsman/issues/419)) ([1cca816](https://github.com/boadij/pi-herdsman/commit/1cca816276306abbe4d3e1f21c6ac8180f626cc6))


### Fixes

* **manager:** ignore unrelated Leads in project work status ([#426](https://github.com/boadij/pi-herdsman/issues/426)) ([be8a6c9](https://github.com/boadij/pi-herdsman/commit/be8a6c958c5c2bcb7b805e4c5c9f6cecf106756f))
* **peer:** recognize project-message directories in authority scans ([#429](https://github.com/boadij/pi-herdsman/issues/429)) ([3e4b13b](https://github.com/boadij/pi-herdsman/commit/3e4b13b923a0c0bd920ef533d66c027d1756dd2c))
* **runtime:** tolerate incidental metadata in authority scans and locks ([#425](https://github.com/boadij/pi-herdsman/issues/425)) ([0be6ffa](https://github.com/boadij/pi-herdsman/commit/0be6ffad4f958a4ade982f17b28029c5fd490000))
* **smoke:** gate simulated continuation completion on live evidence ([#431](https://github.com/boadij/pi-herdsman/issues/431)) ([390923d](https://github.com/boadij/pi-herdsman/commit/390923daee8dc326aad6796f5b587cbffc1b2b32))
* **tools:** use portable non-empty coordination strings ([#433](https://github.com/boadij/pi-herdsman/issues/433)) ([ed87613](https://github.com/boadij/pi-herdsman/commit/ed876134fdb778d006d2a19e50b866b0462d6f13))


### Tests

* **ci:** gate runtime changes with simulated smoke acceptance ([#418](https://github.com/boadij/pi-herdsman/issues/418)) ([37e54ab](https://github.com/boadij/pi-herdsman/commit/37e54ab03a560fc6f0aa2f1e5d4bc4c1540268b4))

## [0.28.0](https://github.com/boadij/pi-herdsman/compare/v0.27.0...v0.28.0) (2026-10-16)


### ⚠ BREAKING CHANGES

* **manager:** default to coordination-only tools ([#411](https://github.com/boadij/pi-herdsman/issues/411))

### Features

* **agents:** enable optional Manager and Chief delegation ([#409](https://github.com/boadij/pi-herdsman/issues/409)) ([9fd51d8](https://github.com/boadij/pi-herdsman/commit/9fd51d81038cf1265ea2864ff52ab9059bef99e9))
* **peer:** scope managed Leads to verified worktree groups ([#406](https://github.com/boadij/pi-herdsman/issues/406)) ([3e45a1b](https://github.com/boadij/pi-herdsman/commit/3e45a1b47b96a571e685cd9e5d5ae3f7244f92e7))
* **supervision:** include ordinary Leads in project supervision ([#405](https://github.com/boadij/pi-herdsman/issues/405)) ([1d0a407](https://github.com/boadij/pi-herdsman/commit/1d0a4073bd0ae2114b9bf132e20661b248658a8a))
* **ui:** expose worktree removal in Manager overview ([#401](https://github.com/boadij/pi-herdsman/issues/401)) ([f2064d9](https://github.com/boadij/pi-herdsman/commit/f2064d9536b7fe25ad053371bed9517ff121abf4))


### Fixes

* **lifecycle:** settle prompt-hook shells safely ([#388](https://github.com/boadij/pi-herdsman/issues/388)) ([6f9706d](https://github.com/boadij/pi-herdsman/commit/6f9706d01a06d8d8d924796e1aed30699c01d299))
* **supervision:** wake ordinary Leads on Manager messages ([#413](https://github.com/boadij/pi-herdsman/issues/413)) ([a47b2d9](https://github.com/boadij/pi-herdsman/commit/a47b2d942977fe6662f47d41f1877c7694a2fb25))


### Refactoring

* **instructions:** remove prescribed coordination workspace ([#399](https://github.com/boadij/pi-herdsman/issues/399)) ([f0267ac](https://github.com/boadij/pi-herdsman/commit/f0267ac823c6aa8c9679a3c4074fbc45c723ac7d))
* **manager:** default to coordination-only tools ([#411](https://github.com/boadij/pi-herdsman/issues/411)) ([4c3ca87](https://github.com/boadij/pi-herdsman/commit/4c3ca8764e9e69b7219da7881a423237ba1d01a5))


### Documentation

* **principles:** minimize model decision burden ([#407](https://github.com/boadij/pi-herdsman/issues/407)) ([7caebe4](https://github.com/boadij/pi-herdsman/commit/7caebe48896390ee739e8ea98ee46456c74d3da3))


### Other Changes

* **runtime:** adopt Pi 1.3.0 ([#404](https://github.com/boadij/pi-herdsman/issues/404)) ([ec4a0bf](https://github.com/boadij/pi-herdsman/commit/ec4a0bf1e19fa3541a17bc2470a151e7f7c093dc))

## [0.27.0](https://github.com/boadij/pi-herdsman/compare/v0.26.0...v0.27.0) (2026-10-15)


### Features

* **agents:** clarify internal review and roster-agnostic guidance ([#384](https://github.com/boadij/pi-herdsman/issues/384)) ([0dc62d3](https://github.com/boadij/pi-herdsman/commit/0dc62d39b63afe2d273d687b9e49e7114f2fcfa3))
* **agents:** streamline runtime capability discovery ([#380](https://github.com/boadij/pi-herdsman/issues/380)) ([a422c80](https://github.com/boadij/pi-herdsman/commit/a422c804b5fdf2f2bf631695bb12d8539e053071))


### Fixes

* **agents:** follow symlinked agent definitions ([#392](https://github.com/boadij/pi-herdsman/issues/392)) ([d919eae](https://github.com/boadij/pi-herdsman/commit/d919eaed8383fc56a2e8a9eeabfaa9cb21470e26))
* **agents:** remove misleading shared shell guidance ([#396](https://github.com/boadij/pi-herdsman/issues/396)) ([c373f45](https://github.com/boadij/pi-herdsman/commit/c373f458ca3cb7cc5f487acd7d1d034f56082c3d))
* **runtime:** adopt Pi 1.2.0 and validate custom-message startup ([#385](https://github.com/boadij/pi-herdsman/issues/385)) ([24e085b](https://github.com/boadij/pi-herdsman/commit/24e085b14598dc3990c36a4c83cc7715735cee62))


### Tests

* **smoke:** own Herdr bootstrap and preserve failure evidence ([#394](https://github.com/boadij/pi-herdsman/issues/394)) ([1a7c90d](https://github.com/boadij/pi-herdsman/commit/1a7c90d66cf961659d419a79f292d35d486c6b5c))


### Other Changes

* **runtime:** adopt Herdr 0.9.5 ([#397](https://github.com/boadij/pi-herdsman/issues/397)) ([0562c43](https://github.com/boadij/pi-herdsman/commit/0562c4392c1e64b35e962a26e68c5ca115090cd6))

## [0.26.0](https://github.com/boadij/pi-herdsman/compare/v0.25.1...v0.26.0) (2026-10-12)


### Features

* **manager:** add accessible worktree removal ([#373](https://github.com/boadij/pi-herdsman/issues/373)) ([d548c48](https://github.com/boadij/pi-herdsman/commit/d548c48e945182d5343d6b1b113f9e7808713e6a))
* **ui:** name Herdr tabs by Herdsman role ([#378](https://github.com/boadij/pi-herdsman/issues/378)) ([c72acad](https://github.com/boadij/pi-herdsman/commit/c72acadfe7ab1f6602bb698c6ef1d29eea34bf35))


### Fixes

* **runtime:** converge terminal execution failures across hierarchy ([#366](https://github.com/boadij/pi-herdsman/issues/366)) ([321114d](https://github.com/boadij/pi-herdsman/commit/321114de1b061502a39aa67cf1f368a42c7b8689))


### Documentation

* clarify architectural history and interface contracts ([#370](https://github.com/boadij/pi-herdsman/issues/370)) ([0447493](https://github.com/boadij/pi-herdsman/commit/0447493b07d26f5c6c03f83ac9f5a3827b897c69))
* **testing:** prefer simulated smoke before live acceptance ([#379](https://github.com/boadij/pi-herdsman/issues/379)) ([56bd025](https://github.com/boadij/pi-herdsman/commit/56bd02583aaba027ab044bf027a4693d558e8f66))


### Tests

* **smoke:** add Pi-native simulated smoke testing ([#377](https://github.com/boadij/pi-herdsman/issues/377)) ([44698e4](https://github.com/boadij/pi-herdsman/commit/44698e40fcd6b5b50d6e073fbbdadf951b424ef5))


### Other Changes

* **dev:** add on-demand simplification audit skill ([#359](https://github.com/boadij/pi-herdsman/issues/359)) ([7cf50e8](https://github.com/boadij/pi-herdsman/commit/7cf50e824b8b5a7a9af0b4130cb533e24a0e0b57))

## [0.25.1](https://github.com/boadij/pi-herdsman/compare/v0.25.0...v0.25.1) (2026-10-10)


### Refactoring

* **controller:** share managed-agent listing dependencies ([#362](https://github.com/boadij/pi-herdsman/issues/362)) ([0869b58](https://github.com/boadij/pi-herdsman/commit/0869b5814e6070bb53dd89a66aab3df18b578b2a)), closes [#360](https://github.com/boadij/pi-herdsman/issues/360)
* **supervision:** consolidate atomic record publication ([#364](https://github.com/boadij/pi-herdsman/issues/364)) ([5b08161](https://github.com/boadij/pi-herdsman/commit/5b0816158464e33387cd34d52f9ad0f38224930b)), closes [#361](https://github.com/boadij/pi-herdsman/issues/361)
* **supervision:** remove unused record aliases ([#365](https://github.com/boadij/pi-herdsman/issues/365)) ([445bb4e](https://github.com/boadij/pi-herdsman/commit/445bb4ed8a62b106aeace064020b99a4051fa57c))

## [0.25.0](https://github.com/boadij/pi-herdsman/compare/v0.24.0...v0.25.0) (2026-10-10)


### Features

* **config:** add Manager and Chief role definitions ([#354](https://github.com/boadij/pi-herdsman/issues/354)) ([bce241d](https://github.com/boadij/pi-herdsman/commit/bce241df0b87d21444824ed231a9836d234e2c84))
* **lead:** align dependency-aware delegation across orchestration Leads ([#356](https://github.com/boadij/pi-herdsman/issues/356)) ([304854b](https://github.com/boadij/pi-herdsman/commit/304854bc514f32e13689f46fd8417be167143b20))
* **session:** automatically name managed Pi sessions ([#358](https://github.com/boadij/pi-herdsman/issues/358)) ([5ff11c6](https://github.com/boadij/pi-herdsman/commit/5ff11c61cd377d9d4b3cee525c3caa576c4a8b86))


### Fixes

* **agents:** stop owned agent trees across workspaces ([#349](https://github.com/boadij/pi-herdsman/issues/349)) ([0c779bb](https://github.com/boadij/pi-herdsman/commit/0c779bb7266fe71eabf3ae80194bb073acb43cfd))
* **dev:** prepare dependencies before delegated worktree startup ([#351](https://github.com/boadij/pi-herdsman/issues/351)) ([87388e7](https://github.com/boadij/pi-herdsman/commit/87388e71a50aff29f289b5888402460b94bd97c6))


### Other Changes

* **dev:** pin Prettier and enforce formatting ([#357](https://github.com/boadij/pi-herdsman/issues/357)) ([540fab0](https://github.com/boadij/pi-herdsman/commit/540fab08421054f28fccd2a0449344409d3eea5a)), closes [#346](https://github.com/boadij/pi-herdsman/issues/346)

## [0.24.0](https://github.com/boadij/pi-herdsman/compare/v0.23.0...v0.24.0) (2026-10-10)


### Features

* **ui:** enable verified click-to-focus in status widgets ([#342](https://github.com/boadij/pi-herdsman/issues/342)) ([b7ca8fd](https://github.com/boadij/pi-herdsman/commit/b7ca8fdbfac7c431d1f4d22bc90ac8c6452c6f7e))


### Fixes

* **supervision:** preserve messages until delivery and reconcile Manager identity ([#339](https://github.com/boadij/pi-herdsman/issues/339)) ([f9b955a](https://github.com/boadij/pi-herdsman/commit/f9b955a815b05b624c8a8f6c343c5c3bf914d860))
* **ui:** repair managed Lead to Manager navigation ([#344](https://github.com/boadij/pi-herdsman/issues/344)) ([d0777bc](https://github.com/boadij/pi-herdsman/commit/d0777bc651ed3ccf4a87cdf646dcf842d7b05fe4))

## [0.23.0](https://github.com/boadij/pi-herdsman/compare/v0.22.2...v0.23.0) (2026-10-09)


### Features

* **agents:** land managed-agent context sharing ([#329](https://github.com/boadij/pi-herdsman/issues/329)) ([2733566](https://github.com/boadij/pi-herdsman/commit/273356684bd43d91c7478cbd9d5e792f8a24fc01))

## [0.22.2](https://github.com/boadij/pi-herdsman/compare/v0.22.1...v0.22.2) (2026-10-09)


### Fixes

* **manager:** reconcile project assignments with worktrees ([#334](https://github.com/boadij/pi-herdsman/issues/334)) ([bc679d7](https://github.com/boadij/pi-herdsman/commit/bc679d7f55af946b1fd7798ded92ea3e149681d3))


### Refactoring

* **lead:** default orchestrators to coordination-only tools ([#336](https://github.com/boadij/pi-herdsman/issues/336)) ([9ee5b39](https://github.com/boadij/pi-herdsman/commit/9ee5b397ac9aa0127dcc2f55f4ad79bbb965576e))


### Documentation

* **adr:** define worktree-backed project assignment lifecycle ([#331](https://github.com/boadij/pi-herdsman/issues/331)) ([123848b](https://github.com/boadij/pi-herdsman/commit/123848b506a8da94f48b1a482fd43dcc87c1358d))
* establish performance and efficiency principle ([#335](https://github.com/boadij/pi-herdsman/issues/335)) ([7d1dfef](https://github.com/boadij/pi-herdsman/commit/7d1dfef0be280d748d21cede5861d35411ff135c))

## [0.22.1](https://github.com/boadij/pi-herdsman/compare/v0.22.0...v0.22.1) (2026-10-09)


### Performance

* **runtime:** reduce idle mailbox polling ([#325](https://github.com/boadij/pi-herdsman/issues/325)) ([4c5c46d](https://github.com/boadij/pi-herdsman/commit/4c5c46dc2bed70408a4b701a7872ed68614fec39))
* **snapshot:** eliminate redundant scans and traversals ([#328](https://github.com/boadij/pi-herdsman/issues/328)) ([9b9c218](https://github.com/boadij/pi-herdsman/commit/9b9c2186c68477884b009da9d4df0f19db49c8b7)), closes [#321](https://github.com/boadij/pi-herdsman/issues/321)
* **supervision:** reduce redundant fleet observation ([#326](https://github.com/boadij/pi-herdsman/issues/326)) ([91c5422](https://github.com/boadij/pi-herdsman/commit/91c54221c635efb54138eac5568497db1f7bcd03))


### Documentation

* **readme:** Revise demo description and update demo link ([#322](https://github.com/boadij/pi-herdsman/issues/322)) ([d5bf7e6](https://github.com/boadij/pi-herdsman/commit/d5bf7e62885b20b2a1e6aa0b1b6325fb1c51caa6))

## [0.22.0](https://github.com/boadij/pi-herdsman/compare/v0.21.3...v0.22.0) (2026-10-08)


### ⚠ BREAKING CHANGES

* adopt verb-first coordination semantics ([#297](https://github.com/boadij/pi-herdsman/issues/297))

### Features

* adopt verb-first coordination semantics ([#297](https://github.com/boadij/pi-herdsman/issues/297)) ([05eec19](https://github.com/boadij/pi-herdsman/commit/05eec19182f4d65c2f5d6c291efc3eb444110610))
* **lead:** add configurable execution profiles ([#304](https://github.com/boadij/pi-herdsman/issues/304)) ([96041a0](https://github.com/boadij/pi-herdsman/commit/96041a0e58ca84ccf00d4d4697a523dba4a759c5))
* **manager:** define managed Lead authority and takeover ([#284](https://github.com/boadij/pi-herdsman/issues/284)) ([c063fec](https://github.com/boadij/pi-herdsman/commit/c063fec3412b43131e262ceab37c8503f7947184))
* **ui:** show effective Lead execution mode in status widget ([#318](https://github.com/boadij/pi-herdsman/issues/318)) ([72a1fd2](https://github.com/boadij/pi-herdsman/commit/72a1fd23e3804caf76f1dceaad8f769c6a77367f))


### Fixes

* **config:** preserve agent-definition key order ([#308](https://github.com/boadij/pi-herdsman/issues/308)) ([cfefb54](https://github.com/boadij/pi-herdsman/commit/cfefb54d8da8e7cb6d760751ae84b46691e81e9e))
* **context:** deliver retirement guidance before continuation ([#310](https://github.com/boadij/pi-herdsman/issues/310)) ([c0df272](https://github.com/boadij/pi-herdsman/commit/c0df27207d54ecb0baa5c991fdc7e65c1750c4d5))
* **manager:** clarify project report evidence boundaries ([#315](https://github.com/boadij/pi-herdsman/issues/315)) ([5f48aa9](https://github.com/boadij/pi-herdsman/commit/5f48aa985aff93bdae67f24768fd519e92275387))
* **runtime:** adopt Pi 1.1.0 with cancellation-safe settlement ([#305](https://github.com/boadij/pi-herdsman/issues/305)) ([b452e9b](https://github.com/boadij/pi-herdsman/commit/b452e9bfa710ba464dffd8badea67214526b3d47))
* **ui:** align Agent Definition click expansion ([#296](https://github.com/boadij/pi-herdsman/issues/296)) ([2136666](https://github.com/boadij/pi-herdsman/commit/2136666ae95b46bc20765ba737c3619ad8d2b715)), closes [#295](https://github.com/boadij/pi-herdsman/issues/295)


### Refactoring

* **ui:** make /herdsman the progressive entry point ([#300](https://github.com/boadij/pi-herdsman/issues/300)) ([3603d9f](https://github.com/boadij/pi-herdsman/commit/3603d9fca8b5bbe1cc9682d8c1ca8087dd96c9d6))


### Documentation

* define progressive product power ([#299](https://github.com/boadij/pi-herdsman/issues/299)) ([6454f43](https://github.com/boadij/pi-herdsman/commit/6454f43bf0b5543fa2fb1706bf8ca3e6d3d96dde))


### Other Changes

* **agent-definitions:** standardize frontmatter key order and array syntax ([23fec74](https://github.com/boadij/pi-herdsman/commit/23fec74bbd5bc45b8484dae6034bdf108ca6b2f6))
* **test:** generalize bundled definition path assertion ([#314](https://github.com/boadij/pi-herdsman/issues/314)) ([a61afef](https://github.com/boadij/pi-herdsman/commit/a61afef35cdd78e5ac8153f26c69ff31833e3f14))

## [0.21.3](https://github.com/boadij/pi-herdsman/compare/v0.21.2...v0.21.3) (2026-10-06)


### Fixes

* **package:** update agent-definitions skill path ([#292](https://github.com/boadij/pi-herdsman/issues/292)) ([ef0b1a5](https://github.com/boadij/pi-herdsman/commit/ef0b1a5991e47a37e144fd6be709e13d202b201f))
* **ui:** align custom message click expansion ([#290](https://github.com/boadij/pi-herdsman/issues/290)) ([bb08c0b](https://github.com/boadij/pi-herdsman/commit/bb08c0bce68f5c2cfb00262a53b3ae2c38bcfc66))


### Refactoring

* **skills:** rename pi-herdsman-agent-definitions to agent-definitions ([41d5c02](https://github.com/boadij/pi-herdsman/commit/41d5c02cb8837c791330c3dfbf2f11747b523528))

## [0.21.2](https://github.com/boadij/pi-herdsman/compare/v0.21.1...v0.21.2) (2026-10-06)


### Refactoring

* **context:** persist retirement guidance ([#280](https://github.com/boadij/pi-herdsman/issues/280)) ([e538a4b](https://github.com/boadij/pi-herdsman/commit/e538a4b404c342f7d1ce4468452e3922da7c28be))

## [0.21.1](https://github.com/boadij/pi-herdsman/compare/v0.21.0...v0.21.1) (2026-10-06)


### Fixes

* **agent:** project direct ownership into managed Agent context ([#287](https://github.com/boadij/pi-herdsman/issues/287)) ([3fa80a6](https://github.com/boadij/pi-herdsman/commit/3fa80a6c74070efec418d22e0a0551070afde0b4))
* **runtime:** adopt Pi 1.0.4 with closed tool policy ([#286](https://github.com/boadij/pi-herdsman/issues/286)) ([e92f58d](https://github.com/boadij/pi-herdsman/commit/e92f58dc418de5d2812d1a2de095b9e5525deab3))
* **ui:** restore Lead ancestry in delegating Agent breadcrumbs ([#283](https://github.com/boadij/pi-herdsman/issues/283)) ([ce22333](https://github.com/boadij/pi-herdsman/commit/ce223336408ae11109e4a1315b98df2d0177e460))

## [0.21.0](https://github.com/boadij/pi-herdsman/compare/v0.20.1...v0.21.0) (2026-10-05)


### Features

* **config:** add Agent-definition management skill ([#271](https://github.com/boadij/pi-herdsman/issues/271)) ([47e8714](https://github.com/boadij/pi-herdsman/commit/47e87148936489157d12d377c92b8a23d7db2fb0))


### Fixes

* **manager:** consume delivered project messages ([#269](https://github.com/boadij/pi-herdsman/issues/269)) ([fd71d4d](https://github.com/boadij/pi-herdsman/commit/fd71d4d4f62be7610cd3ec9835e9699382a4dcec))
* **presentation:** preserve staff project context ([#268](https://github.com/boadij/pi-herdsman/issues/268)) ([e154b97](https://github.com/boadij/pi-herdsman/commit/e154b976fa4ac722772ed57459d44fff4c71b518))
* **release:** publish preview tarball locally ([#276](https://github.com/boadij/pi-herdsman/issues/276)) ([b680574](https://github.com/boadij/pi-herdsman/commit/b6805746289c83c4ef2af8d0be901ba143a18e60))
* **release:** tag preview dry-run publish ([#275](https://github.com/boadij/pi-herdsman/issues/275)) ([dea6768](https://github.com/boadij/pi-herdsman/commit/dea6768582384ef7978edda93c06f6a9ba7259ad))
* **supervision:** steer active direct reports ([#272](https://github.com/boadij/pi-herdsman/issues/272)) ([ee69e58](https://github.com/boadij/pi-herdsman/commit/ee69e582759f2c43a33f4589877cdaa8a38123e0))


### Documentation

* make positive steering structural ([#263](https://github.com/boadij/pi-herdsman/issues/263)) ([7595a37](https://github.com/boadij/pi-herdsman/commit/7595a37602884f73701ef2ddb218dfb0287228bb))

## [0.20.1](https://github.com/boadij/pi-herdsman/compare/v0.20.0...v0.20.1) (2026-10-04)


### Fixes

* **stats:** avoid global session discovery for Manager stats ([#258](https://github.com/boadij/pi-herdsman/issues/258)) ([7dcc10e](https://github.com/boadij/pi-herdsman/commit/7dcc10ecae85aeb49abd2d28bc6151c8f98d74ec))
* **ui:** identify Lead role in status widget ([#259](https://github.com/boadij/pi-herdsman/issues/259)) ([a819aeb](https://github.com/boadij/pi-herdsman/commit/a819aebbe003ba3e4df189fc5ba68bc1496f5121))

## [0.20.0](https://github.com/boadij/pi-herdsman/compare/v0.19.1...v0.20.0) (2026-10-04)


### Features

* **config:** expose managed Lead settings in Definitions ([#249](https://github.com/boadij/pi-herdsman/issues/249)) ([df361e0](https://github.com/boadij/pi-herdsman/commit/df361e010941cb310446cb374bf91fb14ea29b4c))
* **config:** make managed project Leads definition-driven ([#247](https://github.com/boadij/pi-herdsman/issues/247)) ([e489fe0](https://github.com/boadij/pi-herdsman/commit/e489fe05bc9664c6739103ac91eb4278763d2496))
* **manager:** support optional automatic activation ([#245](https://github.com/boadij/pi-herdsman/issues/245)) ([1405eb4](https://github.com/boadij/pi-herdsman/commit/1405eb460bb5dc2a0ee44945de20bc5fe79fbc2a))
* **stats:** include managed Lead trees in Manager session stats ([#255](https://github.com/boadij/pi-herdsman/issues/255)) ([0152a93](https://github.com/boadij/pi-herdsman/commit/0152a9348c6375728707bb1c9b28e3f0ae12ec1d))
* **ui:** unify Herdsman management menus ([#254](https://github.com/boadij/pi-herdsman/issues/254)) ([900f585](https://github.com/boadij/pi-herdsman/commit/900f585fd7a6bc32db4341580dcb0aea6c17cb8a))


### Fixes

* **installer:** preserve native runtime update paths ([#240](https://github.com/boadij/pi-herdsman/issues/240)) ([bf5d7c2](https://github.com/boadij/pi-herdsman/commit/bf5d7c23ccc204a54a03398def40f4dd33397546))
* **manager:** hand off project Lead responses without Agent runs ([#252](https://github.com/boadij/pi-herdsman/issues/252)) ([99a8843](https://github.com/boadij/pi-herdsman/commit/99a884324f97b900980a88c91b69dedf0fe0d5b8))
* **manager:** prevent project message replay after tree navigation ([#241](https://github.com/boadij/pi-herdsman/issues/241)) ([387d232](https://github.com/boadij/pi-herdsman/commit/387d23261482d3d59f00233159968343f61d79bb))
* **presentation:** clarify coordination identity and Chief hierarchy ([#244](https://github.com/boadij/pi-herdsman/issues/244)) ([335d195](https://github.com/boadij/pi-herdsman/commit/335d195a38d360fb3789e711af014f36e550527b))
* **smoke:** enforce package runtime baselines ([#251](https://github.com/boadij/pi-herdsman/issues/251)) ([1094a43](https://github.com/boadij/pi-herdsman/commit/1094a43b9e1272953d30ec9638c1ea9366c3a625))
* **tools:** stop opting into provider strict sampling ([#239](https://github.com/boadij/pi-herdsman/issues/239)) ([71a4208](https://github.com/boadij/pi-herdsman/commit/71a4208e10f61fb517b3e5bf8c6c9c5d1f5d9491))


### Refactoring

* **coordination:** harden Lead runtime contract ([#253](https://github.com/boadij/pi-herdsman/issues/253)) ([9e5bbd7](https://github.com/boadij/pi-herdsman/commit/9e5bbd7bc81afedbd95623a4ca4b2af89487a25e))
* **runtime:** extract extension runtime boundaries ([#238](https://github.com/boadij/pi-herdsman/issues/238)) ([4b3747b](https://github.com/boadij/pi-herdsman/commit/4b3747bb9eaaf9e1410724627aa7ac86e09ffc6e))


### Documentation

* **adr:** use integration-agnostic orchestration primitives ([#234](https://github.com/boadij/pi-herdsman/issues/234)) ([6f166a6](https://github.com/boadij/pi-herdsman/commit/6f166a67e997791a6bc25d38cbcf4dcea14ce470))
* define product philosophy ([#233](https://github.com/boadij/pi-herdsman/issues/233)) ([31e0865](https://github.com/boadij/pi-herdsman/commit/31e0865f242b936c3782a042693beb83cb5b8a94))

## [0.19.1](https://github.com/boadij/pi-herdsman/compare/v0.19.0...v0.19.1) (2026-10-02)


### Performance

* make periodic status and supervision transcript-free ([#229](https://github.com/boadij/pi-herdsman/issues/229)) ([f4f249a](https://github.com/boadij/pi-herdsman/commit/f4f249a2b2c74d2a5c4c960b9705ca9ea6974c80))

## [0.19.0](https://github.com/boadij/pi-herdsman/compare/v0.18.0...v0.19.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* add project-scoped Manager work orchestration ([#144](https://github.com/boadij/pi-herdsman/issues/144))

### Features

* add owned session usage stats ([#177](https://github.com/boadij/pi-herdsman/issues/177)) ([5d1800c](https://github.com/boadij/pi-herdsman/commit/5d1800c657017a2de1d4403820885455663f9fd5))
* add project-scoped Manager work orchestration ([#144](https://github.com/boadij/pi-herdsman/issues/144)) ([8f389b7](https://github.com/boadij/pi-herdsman/commit/8f389b71464e4a9582bedb3558496d4306a76608))
* **manager:** automate project handoffs and supervisor awareness ([#201](https://github.com/boadij/pi-herdsman/issues/201)) ([5909f7d](https://github.com/boadij/pi-herdsman/commit/5909f7dc82ff51bdf197c841badee9be30729e9c))
* reject incompatible live Herdsman builds ([#219](https://github.com/boadij/pi-herdsman/issues/219)) ([fd2de5a](https://github.com/boadij/pi-herdsman/commit/fd2de5af43bc0eac21432afe28651092c22c61dd))
* **ui:** align supervision with Lead status ([#215](https://github.com/boadij/pi-herdsman/issues/215)) ([d77655e](https://github.com/boadij/pi-herdsman/commit/d77655e15c171b35afe964312d72b3488d267687))


### Fixes

* allocate semantic result refs globally ([#213](https://github.com/boadij/pi-herdsman/issues/213)) ([9688a33](https://github.com/boadij/pi-herdsman/commit/9688a3392f01faec64391ae0062b992854b6c8f2))
* **context:** place pre-turn synthetic context before user message ([#221](https://github.com/boadij/pi-herdsman/issues/221)) ([b38a6d3](https://github.com/boadij/pi-herdsman/commit/b38a6d384df5dfb6ecc78c3c981ce8e80fa68e51))
* **coordination:** make file handoff guidance consistent across roles ([#223](https://github.com/boadij/pi-herdsman/issues/223)) ([e75a7dd](https://github.com/boadij/pi-herdsman/commit/e75a7dd700df4323cf32bf9cf046dc5a1f21c117))
* keep bootstrap-installed extension updateable ([#175](https://github.com/boadij/pi-herdsman/issues/175)) ([bace16d](https://github.com/boadij/pi-herdsman/commit/bace16daa07791ad67bdb742da975456ce7dc553))
* **manager:** align project assignment payload limits ([#217](https://github.com/boadij/pi-herdsman/issues/217)) ([01f9b27](https://github.com/boadij/pi-herdsman/commit/01f9b271383514af435cd3699627b205e153467e))
* **presentation:** restore project message rendering ([#216](https://github.com/boadij/pi-herdsman/issues/216)) ([40cb1a2](https://github.com/boadij/pi-herdsman/commit/40cb1a2e27f2bac239f8d90f710dcc6c74ea4271))
* preserve semantic result refs across handoffs ([#211](https://github.com/boadij/pi-herdsman/issues/211)) ([5a29780](https://github.com/boadij/pi-herdsman/commit/5a29780fe346ad08fde26851d2b7dd6c117f8cb6))


### Refactoring

* **coordination:** make managed Leads orchestration-first ([#224](https://github.com/boadij/pi-herdsman/issues/224)) ([85a4ddf](https://github.com/boadij/pi-herdsman/commit/85a4ddf721158c9650df1bd15b643b2153bdd7f7))
* **manager:** make project lifecycle manager-owned ([#196](https://github.com/boadij/pi-herdsman/issues/196)) ([156b1c6](https://github.com/boadij/pi-herdsman/commit/156b1c661a2e147d6bb2ef415abe44dd6b11af2f))
* **manager:** retire project work on worktree removal ([#226](https://github.com/boadij/pi-herdsman/issues/226)) ([ad403ad](https://github.com/boadij/pi-herdsman/commit/ad403ad4c3d78b07c2f449e5a57f38f00206fc74))
* **manager:** split staff_delegate and staff_resume ([#220](https://github.com/boadij/pi-herdsman/issues/220)) ([382a188](https://github.com/boadij/pi-herdsman/commit/382a18800198b082730d89cd4132d38d25b5d669)), closes [#197](https://github.com/boadij/pi-herdsman/issues/197)


### Documentation

* add community discussions link ([98e5bf8](https://github.com/boadij/pi-herdsman/commit/98e5bf8659c37dd60c6ee4b53ea6aadf09dcc58a))
* **adr:** preserve prompt-cache continuity and pre-compaction retirement ([#191](https://github.com/boadij/pi-herdsman/issues/191)) ([464b3d6](https://github.com/boadij/pi-herdsman/commit/464b3d62bdda7bca853617f89b068dfe6ca88f1a))
* backfill architecture decisions ([#188](https://github.com/boadij/pi-herdsman/issues/188)) ([d35eb33](https://github.com/boadij/pi-herdsman/commit/d35eb33998a51d0f8cb71cdcbcdc151da90b5b35))
* establish architecture decision records ([#186](https://github.com/boadij/pi-herdsman/issues/186)) ([7c7ecda](https://github.com/boadij/pi-herdsman/commit/7c7ecda1937aafc11e1f8c281464f56771f4a374))
* install dependencies before local validation ([#212](https://github.com/boadij/pi-herdsman/issues/212)) ([3e7692b](https://github.com/boadij/pi-herdsman/commit/3e7692b7540fcd8f283bfb7c21ebd69add95dc03))
* prefer positive steering in agent instructions ([#193](https://github.com/boadij/pi-herdsman/issues/193)) ([077366b](https://github.com/boadij/pi-herdsman/commit/077366b58ae4b4d67a4b57d6bf250930f0b4c30f))
* redesign README and documentation architecture ([#182](https://github.com/boadij/pi-herdsman/issues/182)) ([a209ff7](https://github.com/boadij/pi-herdsman/commit/a209ff79d0436120cf7adfb7d6850b8616b4d0c5))


### Tests

* harden live smoke against stalls and transient observations ([#210](https://github.com/boadij/pi-herdsman/issues/210)) ([e9a4766](https://github.com/boadij/pi-herdsman/commit/e9a476601f4fa167fce011d58eff041800cb7d0a))


### Other Changes

* **deps:** update supported Pi runtime to 0.99.2 ([#194](https://github.com/boadij/pi-herdsman/issues/194)) ([a6e07e1](https://github.com/boadij/pi-herdsman/commit/a6e07e13e3f034af244f2148ab7121dffce97a9b))
* **deps:** update supported Pi runtime to 1.0.0 ([#209](https://github.com/boadij/pi-herdsman/issues/209)) ([9015413](https://github.com/boadij/pi-herdsman/commit/90154134fdaf3851b7e7768abf697506ca5e344a))

## [0.18.0](https://github.com/boadij/pi-herdsman/compare/v0.17.1...v0.18.0) (2026-09-28)


### Features

* add deterministic host installer ([#167](https://github.com/boadij/pi-herdsman/issues/167)) ([91ad5b1](https://github.com/boadij/pi-herdsman/commit/91ad5b1238d3080832672e197669c239d4cbe74d))


### Tests

* decouple smoke model from invoking agent ([#174](https://github.com/boadij/pi-herdsman/issues/174)) ([472bc3a](https://github.com/boadij/pi-herdsman/commit/472bc3ae9469f950ce01d00f4ed26822414485ac))
* make async synchronization deterministic ([#172](https://github.com/boadij/pi-herdsman/issues/172)) ([8360920](https://github.com/boadij/pi-herdsman/commit/8360920beaf59f09cf887d3daa29efcc10b4ec56))

## [0.17.1](https://github.com/boadij/pi-herdsman/compare/v0.17.0...v0.17.1) (2026-09-27)


### Fixes

* tolerate transient fresh-pane startup ([#169](https://github.com/boadij/pi-herdsman/issues/169)) ([612d0de](https://github.com/boadij/pi-herdsman/commit/612d0de9bc720a151bfa84b1b2dc5e2cf4a3cef4))

## [0.17.0](https://github.com/boadij/pi-herdsman/compare/v0.16.0...v0.17.0) (2026-09-27)


### ⚠ BREAKING CHANGES

* expose semantic coordination tools ([#154](https://github.com/boadij/pi-herdsman/issues/154))

### Features

* add isolated live smoke harness ([#156](https://github.com/boadij/pi-herdsman/issues/156)) ([f0aec40](https://github.com/boadij/pi-herdsman/commit/f0aec405d8607522a2d48611942c14aa1df124c5))
* expose semantic coordination tools ([#154](https://github.com/boadij/pi-herdsman/issues/154)) ([cc33216](https://github.com/boadij/pi-herdsman/commit/cc3321644c5c316fb781ff130770b8b5b031504c))
* **ui:** polish status and management presentation ([#162](https://github.com/boadij/pi-herdsman/issues/162)) ([258de17](https://github.com/boadij/pi-herdsman/commit/258de17151fe43f8689f0a981f9f94b7997758d2))


### Fixes

* make stale-agent recovery converge ([#166](https://github.com/boadij/pi-herdsman/issues/166)) ([f9d1287](https://github.com/boadij/pi-herdsman/commit/f9d1287f3479133555f837996f93d8d3cfcce49d))
* require relevant artifacts in agent handoffs ([#164](https://github.com/boadij/pi-herdsman/issues/164)) ([2a146f0](https://github.com/boadij/pi-herdsman/commit/2a146f09f5b3e4a3f2e5bf950165a8f473bc91ca))
* resolve continue from owned session history ([#159](https://github.com/boadij/pi-herdsman/issues/159)) ([f88fb37](https://github.com/boadij/pi-herdsman/commit/f88fb37470fe94ece8bf6ad892af02a3818a6eff))


### Documentation

* document isolated smoke harness ([a414dcd](https://github.com/boadij/pi-herdsman/commit/a414dcd84b4664b1add6c8e559a10d28499a9482))


### CI

* add npm PR preview publishing ([#149](https://github.com/boadij/pi-herdsman/issues/149)) ([fa2d141](https://github.com/boadij/pi-herdsman/commit/fa2d14143cf9228f90682445318600665f458917))


### Other Changes

* add focused testing skill ([#165](https://github.com/boadij/pi-herdsman/issues/165)) ([b51bc52](https://github.com/boadij/pi-herdsman/commit/b51bc52ea04c309bd6ce350d0bd8650cb91e45a6))

## [0.16.0](https://github.com/boadij/pi-herdsman/compare/v0.15.0...v0.16.0) (2026-09-25)


### ⚠ BREAKING CHANGES

* agent delegate no longer accepts fork or timeoutMs, and agent continue no longer accepts timeoutMs. Use continue for an existing managed-agent session and task/files for explicit fresh-agent handoffs.

### Fixes

* canonicalize agent tool inputs ([#148](https://github.com/boadij/pi-herdsman/issues/148)) ([4c728a9](https://github.com/boadij/pi-herdsman/commit/4c728a9db7a12c5e5e97b2abe8eaaa037e15c8a1))
* **container:** suppress npm update notices ([#145](https://github.com/boadij/pi-herdsman/issues/145)) ([7faf5a3](https://github.com/boadij/pi-herdsman/commit/7faf5a311fc20b49ac8a45cb83f73f40db1061ce))


### Documentation

* add contribution guidelines ([c827b0b](https://github.com/boadij/pi-herdsman/commit/c827b0bea1742753f19eed63efa66b48ba90c42c))

## [0.15.0](https://github.com/boadij/pi-herdsman/compare/v0.14.2...v0.15.0) (2026-09-24)


### Features

* include agent session IDs in result provenance ([#138](https://github.com/boadij/pi-herdsman/issues/138)) ([de002d2](https://github.com/boadij/pi-herdsman/commit/de002d200f3eeca6a8f7727b16d5b234d2221b90))
* preserve agent provenance in result handoffs ([#136](https://github.com/boadij/pi-herdsman/issues/136)) ([d4b6373](https://github.com/boadij/pi-herdsman/commit/d4b6373c984f6b5b37f6ae7594d2fb85a394bf82))


### Fixes

* **agents:** let delegated children resolve the model they are given ([#139](https://github.com/boadij/pi-herdsman/issues/139)) ([ea62b36](https://github.com/boadij/pi-herdsman/commit/ea62b3606bced1aed77fd1009f84b1368deb1350))
* **agents:** report Herdr's startup failure instead of our own kill ([#140](https://github.com/boadij/pi-herdsman/issues/140)) ([c2b9d92](https://github.com/boadij/pi-herdsman/commit/c2b9d925852ed5e6a94884db1f2956b49bbfaa15))


### Build

* publish debuggable source-mapped bundle ([#135](https://github.com/boadij/pi-herdsman/issues/135)) ([b7ed794](https://github.com/boadij/pi-herdsman/commit/b7ed794b9ad30e8fca6cb5ce976c85d66cff404f))

## [0.14.2](https://github.com/boadij/pi-herdsman/compare/v0.14.1...v0.14.2) (2026-09-24)


### Fixes

* make Herdsman tool schemas provider-safe ([#133](https://github.com/boadij/pi-herdsman/issues/133)) ([97301db](https://github.com/boadij/pi-herdsman/commit/97301db642a4c166d88f73f6547ea15a24aec037))

## [0.14.1](https://github.com/boadij/pi-herdsman/compare/v0.14.0...v0.14.1) (2026-09-23)


### Fixes

* fail fast on SSH-unsafe home permissions ([#130](https://github.com/boadij/pi-herdsman/issues/130)) ([398cc0f](https://github.com/boadij/pi-herdsman/commit/398cc0fc82ce47a529f404aa6e32fa7b8c01b769))


### CI

* scope validation to affected surfaces ([#129](https://github.com/boadij/pi-herdsman/issues/129)) ([026e1e8](https://github.com/boadij/pi-herdsman/commit/026e1e834af97799c92d6c792919765baf05d7df))

## [0.14.0](https://github.com/boadij/pi-herdsman/compare/v0.13.2...v0.14.0) (2026-09-23)


### Features

* add SSH-ready Herdsman container ([#124](https://github.com/boadij/pi-herdsman/issues/124)) ([9bb43d9](https://github.com/boadij/pi-herdsman/commit/9bb43d99b5a0bf5e476add06f26291ed82736819))

## [0.13.2](https://github.com/boadij/pi-herdsman/compare/v0.13.1...v0.13.2) (2026-09-23)


### Fixes

* attach bounded diagnosis to stale attention ([#126](https://github.com/boadij/pi-herdsman/issues/126)) ([738ec43](https://github.com/boadij/pi-herdsman/commit/738ec43dbdb4ea158fbd13c8987ddef155cb120d))
* continue interrupted agents after Pi settlement ([#123](https://github.com/boadij/pi-herdsman/issues/123)) ([4389247](https://github.com/boadij/pi-herdsman/commit/43892477bfa4a209b7cee0efdf4c525197d22700))
* harden managed-agent cleanup lifecycle ([#127](https://github.com/boadij/pi-herdsman/issues/127)) ([3330696](https://github.com/boadij/pi-herdsman/commit/3330696ddee703956fb367ba9d5c077b6740c592))

## [0.13.1](https://github.com/boadij/pi-herdsman/compare/v0.13.0...v0.13.1) (2026-09-22)


### Refactoring

* consolidate agent handoff contract ([#120](https://github.com/boadij/pi-herdsman/issues/120)) ([b8f58c4](https://github.com/boadij/pi-herdsman/commit/b8f58c46195259e4bc05a9c81e85127646a2f809))


### Other Changes

* validate Pi 0.87.1 ([#121](https://github.com/boadij/pi-herdsman/issues/121)) ([0e36eb0](https://github.com/boadij/pi-herdsman/commit/0e36eb0d477997614bc854bac54829cfe3952b90))

## [0.13.0](https://github.com/boadij/pi-herdsman/compare/v0.12.1...v0.13.0) (2026-09-22)


### ⚠ BREAKING CHANGES

* remove delegate cwd override ([#114](https://github.com/boadij/pi-herdsman/issues/114))

### Fixes

* advertise herdsman tools in pi prompt ([#113](https://github.com/boadij/pi-herdsman/issues/113)) ([986ef5a](https://github.com/boadij/pi-herdsman/commit/986ef5a6fe7390ecc069c95521c31bfd7eaddce9))
* align close availability with preflight ([#109](https://github.com/boadij/pi-herdsman/issues/109)) ([c0f0c59](https://github.com/boadij/pi-herdsman/commit/c0f0c59926bc646a8d900afe5cf69c645b54b0c8))
* align delegating ask_owner guidance ([#115](https://github.com/boadij/pi-herdsman/issues/115)) ([982c7aa](https://github.com/boadij/pi-herdsman/commit/982c7aa74ae9915e60c82a214b22b7926c4f1fa6))
* distinguish unresolved mailbox state during chief activation ([#118](https://github.com/boadij/pi-herdsman/issues/118)) ([0c49b81](https://github.com/boadij/pi-herdsman/commit/0c49b8111d744ce46afaf85ad889d7836a8579a9))
* enforce chief ask finality ([#110](https://github.com/boadij/pi-herdsman/issues/110)) ([3bbf132](https://github.com/boadij/pi-herdsman/commit/3bbf1326c537c7ca62b70aa6eaaa3a922b454aac))
* **settling:** hide close while result delivery is pending ([#107](https://github.com/boadij/pi-herdsman/issues/107)) ([9e4bb79](https://github.com/boadij/pi-herdsman/commit/9e4bb79664c4eaa96f9cff840a4dcea687cf4904))
* surface agent orchestration guidelines ([#116](https://github.com/boadij/pi-herdsman/issues/116)) ([0417b55](https://github.com/boadij/pi-herdsman/commit/0417b555c37a97e8de1d95045cbca143090273be))
* unify agent result handoffs ([#112](https://github.com/boadij/pi-herdsman/issues/112)) ([1fa7685](https://github.com/boadij/pi-herdsman/commit/1fa7685ba661074642fb9d2aa5bfb7300a559029))
* unify process lock validation ([#117](https://github.com/boadij/pi-herdsman/issues/117)) ([bf60fc1](https://github.com/boadij/pi-herdsman/commit/bf60fc1ca1ede5ab5c3df7d035b43b0da8cdbb4b))
* withdraw unhealthy peer presence ([#111](https://github.com/boadij/pi-herdsman/issues/111)) ([a8a19df](https://github.com/boadij/pi-herdsman/commit/a8a19df10b3f4ffceb668fd7fff6a293a05b7f22))


### Refactoring

* remove delegate cwd override ([#114](https://github.com/boadij/pi-herdsman/issues/114)) ([124a7a6](https://github.com/boadij/pi-herdsman/commit/124a7a6b81b4ee5efba901a030d84e109ab39c28))


### Documentation

* codify instruction and interface design principles ([#119](https://github.com/boadij/pi-herdsman/issues/119)) ([61c20be](https://github.com/boadij/pi-herdsman/commit/61c20be77041d8ef5e3f624f6532b5d164e7446c))

## [0.12.1](https://github.com/boadij/pi-herdsman/compare/v0.12.0...v0.12.1) (2026-09-21)


### Fixes

* support peer result selectors ([#105](https://github.com/boadij/pi-herdsman/issues/105)) ([76a07ae](https://github.com/boadij/pi-herdsman/commit/76a07ae41ac2af79d7a90d6902adc289f95979d8))

## [0.12.0](https://github.com/boadij/pi-herdsman/compare/v0.11.1...v0.12.0) (2026-09-21)


### Features

* add cross-runtime lead peer coordination ([#99](https://github.com/boadij/pi-herdsman/issues/99)) ([f0c14ac](https://github.com/boadij/pi-herdsman/commit/f0c14acef540d82c65d6ba2a5fbabfb82371387c))


### Fixes

* add stable agent result handles ([#103](https://github.com/boadij/pi-herdsman/issues/103)) ([b27e706](https://github.com/boadij/pi-herdsman/commit/b27e706d27ba6c44a04f6ccf622c4619e57d9004))
* align session lifecycle with Pi 0.87 ([#101](https://github.com/boadij/pi-herdsman/issues/101)) ([5d4e6ab](https://github.com/boadij/pi-herdsman/commit/5d4e6abce559719278a8a0e3df53429ffe7eb749))
* render result handles in coordination calls ([#104](https://github.com/boadij/pi-herdsman/issues/104)) ([569ae3b](https://github.com/boadij/pi-herdsman/commit/569ae3b52cef7381f433db34e87261daa2b782c9))

## [0.11.1](https://github.com/boadij/pi-herdsman/compare/v0.11.0...v0.11.1) (2026-09-20)


### Fixes

* preserve chief supervision context continuity ([#97](https://github.com/boadij/pi-herdsman/issues/97)) ([8f9ba12](https://github.com/boadij/pi-herdsman/commit/8f9ba12fc1ddbfa4016b9f774d46ac8f4efbad64))

## [0.11.0](https://github.com/boadij/pi-herdsman/compare/v0.10.1...v0.11.0) (2026-09-20)


### Features

* align chief supervision with lead semantics ([#93](https://github.com/boadij/pi-herdsman/issues/93)) ([f82a194](https://github.com/boadij/pi-herdsman/commit/f82a194d38c0829b1fb26318e48fa2f15fea4945))


### CI

* validate built extension with Pi loader ([#96](https://github.com/boadij/pi-herdsman/issues/96)) ([1bd83d8](https://github.com/boadij/pi-herdsman/commit/1bd83d8752826c3c6e0efee0bb3a7c4da0e1ff6f))


### Other Changes

* validate Pi 0.86.1 ([#95](https://github.com/boadij/pi-herdsman/issues/95)) ([8ddf4ae](https://github.com/boadij/pi-herdsman/commit/8ddf4ae8cda3181ee90a5872194c08d616029471))

## [0.10.1](https://github.com/boadij/pi-herdsman/compare/v0.10.0...v0.10.1) (2026-09-19)


### Fixes

* reconcile queues across agent interrupt ([#92](https://github.com/boadij/pi-herdsman/issues/92)) ([16a7b4e](https://github.com/boadij/pi-herdsman/commit/16a7b4ece9fa0249c698977c2c67e6c108b614e6))
* reconcile unresolved agent attention ([#89](https://github.com/boadij/pi-herdsman/issues/89)) ([eff9461](https://github.com/boadij/pi-herdsman/commit/eff946145b7e1ef4fb493be4ea0fadd853b47ce6))


### Other Changes

* audit unresolved work liveness ([#91](https://github.com/boadij/pi-herdsman/issues/91)) ([f68a74f](https://github.com/boadij/pi-herdsman/commit/f68a74f397ad0e74ab245b1eac05bc66c0891202))

## [0.10.0](https://github.com/boadij/pi-herdsman/compare/v0.9.0...v0.10.0) (2026-09-18)


### Features

* add /herdsman alias for /agents ([#88](https://github.com/boadij/pi-herdsman/issues/88)) ([ac1bd2f](https://github.com/boadij/pi-herdsman/commit/ac1bd2f283ec254cb54e3e627db4c22f4e0cfc1d))
* add preemptive agent interrupt ([#84](https://github.com/boadij/pi-herdsman/issues/84)) ([ae23e51](https://github.com/boadij/pi-herdsman/commit/ae23e5165dc65f8246cb2f66f116ceed3dd63454))


### Fixes

* continue interrupted agents with follow-up ([#87](https://github.com/boadij/pi-herdsman/issues/87)) ([15880be](https://github.com/boadij/pi-herdsman/commit/15880be58dcfc9f61b9133319005afe04e2ee477))
* gate npm publish on release creation ([#86](https://github.com/boadij/pi-herdsman/issues/86)) ([b373963](https://github.com/boadij/pi-herdsman/commit/b37396305d2522597ceeaa7ad3ea8334ce2d6642))

## [0.9.0](https://github.com/boadij/pi-herdsman/compare/v0.8.1...v0.9.0) (2026-09-18)


### Features

* add agent transcript action ([#81](https://github.com/boadij/pi-herdsman/issues/81)) ([6a490f7](https://github.com/boadij/pi-herdsman/commit/6a490f7734bf0d0d1d0ad5f78483b40ee111de75))


### Fixes

* improve agent transcript readiness and bounds ([#83](https://github.com/boadij/pi-herdsman/issues/83)) ([b5e0ca6](https://github.com/boadij/pi-herdsman/commit/b5e0ca694f3e7abd50b78e3fc3196275572cff82))

## [0.8.1](https://github.com/boadij/pi-herdsman/compare/v0.8.0...v0.8.1) (2026-09-18)


### Fixes

* make agent inspection passive ([#80](https://github.com/boadij/pi-herdsman/issues/80)) ([7e48ced](https://github.com/boadij/pi-herdsman/commit/7e48ced8eb8741c4b7f0d5608a87e2c33cfdea64))
* preserve cleanup and recovery evidence in agent output ([#78](https://github.com/boadij/pi-herdsman/issues/78)) ([51bcd3c](https://github.com/boadij/pi-herdsman/commit/51bcd3c4df6d50319f7e3e02ae73c417b653f589))


### Refactoring

* **agentic-system-audit:** streamline workflow and enforce reachability verification ([f7bf08a](https://github.com/boadij/pi-herdsman/commit/f7bf08a1ff8ebc364ad49593db08fcd941ae9086))

## [0.8.0](https://github.com/boadij/pi-herdsman/compare/v0.7.4...v0.8.0) (2026-09-17)


### Features

* **chief:** show delegated activity in ambient widget ([#75](https://github.com/boadij/pi-herdsman/issues/75)) ([9dd8765](https://github.com/boadij/pi-herdsman/commit/9dd87655e3c5a0fa75a22d51ccffe9a311f693b4))


### Fixes

* isolate lead agent visibility by ownership ([#77](https://github.com/boadij/pi-herdsman/issues/77)) ([50ebfa8](https://github.com/boadij/pi-herdsman/commit/50ebfa85dbd62d9618600edf57d34009f7d1d50f))

## [0.7.4](https://github.com/boadij/pi-herdsman/compare/v0.7.3...v0.7.4) (2026-09-16)


### Fixes

* harden agent startup rollback ownership ([#72](https://github.com/boadij/pi-herdsman/issues/72)) ([7020157](https://github.com/boadij/pi-herdsman/commit/7020157079887b3f62ce5c71c93cfc5b13c69b1c))
* require Herdr 0.9.1 ([#74](https://github.com/boadij/pi-herdsman/issues/74)) ([b4dbf36](https://github.com/boadij/pi-herdsman/commit/b4dbf368fa9af702cef404ba6a3becbfb4637ac2))

## [0.7.3](https://github.com/boadij/pi-herdsman/compare/v0.7.2...v0.7.3) (2026-09-16)


### Fixes

* diagnose blocked shell startup before agent launch ([#70](https://github.com/boadij/pi-herdsman/issues/70)) ([9f82301](https://github.com/boadij/pi-herdsman/commit/9f82301e92f6215054fc6cb50d8d18d1284c9074))

## [0.7.2](https://github.com/boadij/pi-herdsman/compare/v0.7.1...v0.7.2) (2026-09-15)


### Fixes

* clarify delegated work ownership ([#66](https://github.com/boadij/pi-herdsman/issues/66)) ([f9f65a6](https://github.com/boadij/pi-herdsman/commit/f9f65a60e8a0625e7fa5df50e2a6b002545710ef))
* guide delegated controller navigation ([#69](https://github.com/boadij/pi-herdsman/issues/69)) ([46f4ba0](https://github.com/boadij/pi-herdsman/commit/46f4ba0ff712f6da2380762f39b2eb1f08669eaf))
* preserve agent control during unresolved work ([#68](https://github.com/boadij/pi-herdsman/issues/68)) ([1c325cc](https://github.com/boadij/pi-herdsman/commit/1c325cc404e6eebebb75ce79d38a8fc7f57b3dc6))

## [0.7.1](https://github.com/boadij/pi-herdsman/compare/v0.7.0...v0.7.1) (2026-09-14)


### Fixes

* harden managed-agent lifecycle recovery ([#63](https://github.com/boadij/pi-herdsman/issues/63)) ([6a7bb27](https://github.com/boadij/pi-herdsman/commit/6a7bb271e3276353a00fc74af492a7c430732ca0))

## [0.7.0](https://github.com/boadij/pi-herdsman/compare/v0.6.2...v0.7.0) (2026-09-13)


### Features

* retire managed sessions at compaction ([#62](https://github.com/boadij/pi-herdsman/issues/62)) ([7c7fac4](https://github.com/boadij/pi-herdsman/commit/7c7fac44531f5d736e115149f5520ec0caf27181))

## [0.6.2](https://github.com/boadij/pi-herdsman/compare/v0.6.1...v0.6.2) (2026-09-12)


### Fixes

* detect and bound managed-agent stalls ([#59](https://github.com/boadij/pi-herdsman/issues/59)) ([aeb5716](https://github.com/boadij/pi-herdsman/commit/aeb5716df17d9a89e11d1daaec4fcdbce535adc5))
* keep agent startup status continuous ([#61](https://github.com/boadij/pi-herdsman/issues/61)) ([10ea89a](https://github.com/boadij/pi-herdsman/commit/10ea89a1970087adf93602fbfce29147950abbf7))

## [0.6.1](https://github.com/boadij/pi-herdsman/compare/v0.6.0...v0.6.1) (2026-09-12)


### Fixes

* remove Unix-only portability assumptions ([#56](https://github.com/boadij/pi-herdsman/issues/56)) ([c2da24e](https://github.com/boadij/pi-herdsman/commit/c2da24e1f7abe4a408045937383ba8152ea285ea))


### Documentation

* add project badges ([#58](https://github.com/boadij/pi-herdsman/issues/58)) ([75e5269](https://github.com/boadij/pi-herdsman/commit/75e5269e77205ead9ef80ccc6f4d921f55a7121d))

## [0.6.0](https://github.com/boadij/pi-herdsman/compare/v0.5.2...v0.6.0) (2026-09-12)


### Features

* improve first-use guidance ([#53](https://github.com/boadij/pi-herdsman/issues/53)) ([32021fe](https://github.com/boadij/pi-herdsman/commit/32021fee247be17e28b76088caafc8680e0f131d))
* inherit agent execution settings from controller ([#52](https://github.com/boadij/pi-herdsman/issues/52)) ([e7a16b3](https://github.com/boadij/pi-herdsman/commit/e7a16b352ee5ffb17807ad6dc66138be41308be1))
* polish agents menu navigation and model selection ([#55](https://github.com/boadij/pi-herdsman/issues/55)) ([45b613d](https://github.com/boadij/pi-herdsman/commit/45b613d1654813a81ac1b0ff8ede7f7566350bdc))

## [0.5.2](https://github.com/boadij/pi-herdsman/compare/v0.5.1...v0.5.2) (2026-09-11)


### Fixes

* harden runtime contracts ([#50](https://github.com/boadij/pi-herdsman/issues/50)) ([6d54d6f](https://github.com/boadij/pi-herdsman/commit/6d54d6f7d902f27f8ee8d12c34eb60971d6b7778))


### Documentation

* improve agent fleet discoverability ([#49](https://github.com/boadij/pi-herdsman/issues/49)) ([5613e14](https://github.com/boadij/pi-herdsman/commit/5613e14adad17c3384b9f59c372c959e99a77e4a))

## [0.5.1](https://github.com/boadij/pi-herdsman/compare/v0.5.0...v0.5.1) (2026-09-11)


### Fixes

* clarify missing result references ([#48](https://github.com/boadij/pi-herdsman/issues/48)) ([df98d22](https://github.com/boadij/pi-herdsman/commit/df98d2275cd69f2b72963e41fe4325964e89ca2a))
* prevent stale owner ask notifications ([#46](https://github.com/boadij/pi-herdsman/issues/46)) ([b5b3e7c](https://github.com/boadij/pi-herdsman/commit/b5b3e7c9b212abd53bd0dce800e9c098366c4f44))
* render continued agent identity ([#44](https://github.com/boadij/pi-herdsman/issues/44)) ([e8fa53d](https://github.com/boadij/pi-herdsman/commit/e8fa53de2009a211d638c979d99a809da6f22ffc))
* silence transient result cleanup retries ([#47](https://github.com/boadij/pi-herdsman/issues/47)) ([e7222c8](https://github.com/boadij/pi-herdsman/commit/e7222c8ba38934a1cb7c5a68f8de1e371d9c0e74))

## [0.5.0](https://github.com/boadij/pi-herdsman/compare/v0.4.0...v0.5.0) (2026-09-11)


### ⚠ BREAKING CHANGES

* delegate no longer accepts session; use continue with session for historical context. The legacy resume, start, and assign actions and continuation cross-fields are rejected.
* agent delegate with session no longer accepts label; continuations inherit the label persisted in the saved managed-agent session.
* Pi Herdsman configuration now lives exclusively under <Pi agent dir>/pi-herdsman/config.json. Existing piHerdsman values in Pi global or project settings are no longer read, and project-scoped Herdsman configuration has been removed. No migration or compatibility fallback is provided; missing config uses defaults.

### Features

* split agent continuation from delegation ([#43](https://github.com/boadij/pi-herdsman/issues/43)) ([5088af9](https://github.com/boadij/pi-herdsman/commit/5088af9b0306f701da767ba0fa28ddc3f267a46f))


### Fixes

* decouple agent messaging from Pi keybindings ([#37](https://github.com/boadij/pi-herdsman/issues/37)) ([85dc7fa](https://github.com/boadij/pi-herdsman/commit/85dc7fa35081c5c82bd083b33adb3d4fbbf02dd0))
* **handoff:** replace result paths with stable references ([#40](https://github.com/boadij/pi-herdsman/issues/40)) ([d7c6e4e](https://github.com/boadij/pi-herdsman/commit/d7c6e4ed50f01207bfc0eb0d104e82010d543357))
* show agent definitions in compact calls ([#39](https://github.com/boadij/pi-herdsman/issues/39)) ([9b5ec55](https://github.com/boadij/pi-herdsman/commit/9b5ec55652396dcb2688f0fb76a2dc9d4400c385))
* **storage:** persist herdsman coordination state ([#36](https://github.com/boadij/pi-herdsman/issues/36)) ([ad91a9c](https://github.com/boadij/pi-herdsman/commit/ad91a9ce33551720dfdb1b1a8f2983a4b1a43ab8))


### Refactoring

* consolidate Herdsman persistent state ([#41](https://github.com/boadij/pi-herdsman/issues/41)) ([86e2133](https://github.com/boadij/pi-herdsman/commit/86e21335d350091a3deb2f20adee3eb0cefb0944))
* inherit agent labels on session continuation ([#42](https://github.com/boadij/pi-herdsman/issues/42)) ([a946d6f](https://github.com/boadij/pi-herdsman/commit/a946d6f98d4a901ad082f96e83143ffff21be2f9))

## [0.4.0](https://github.com/boadij/pi-herdsman/compare/v0.3.2...v0.4.0) (2026-09-10)


### Features

* adopt Pi subagent interoperability conventions ([#34](https://github.com/boadij/pi-herdsman/issues/34)) ([9782cc9](https://github.com/boadij/pi-herdsman/commit/9782cc9d25dc8689c1c2d945da2a5d5527048339))


### Fixes

* improve agent definition details ([#32](https://github.com/boadij/pi-herdsman/issues/32)) ([e08579f](https://github.com/boadij/pi-herdsman/commit/e08579f781cc1762a79c7ce1031e35ebe832b299))


### Refactoring

* consolidate on native Pi and Herdr contracts ([#30](https://github.com/boadij/pi-herdsman/issues/30)) ([7af0d4a](https://github.com/boadij/pi-herdsman/commit/7af0d4a714c94290e7846676eaa83cc45b0738cb))


### Documentation

* **assets:** update banner and thumbnail images ([8fa1625](https://github.com/boadij/pi-herdsman/commit/8fa1625463ad743bea33ce9b1506d4d424271bd3))


### CI

* validate pull requests ([#35](https://github.com/boadij/pi-herdsman/issues/35)) ([fc5afb8](https://github.com/boadij/pi-herdsman/commit/fc5afb8b08660c70e470c79f0f2584850c36fcd3))

## [0.3.2](https://github.com/boadij/pi-herdsman/compare/v0.3.1...v0.3.2) (2026-09-10)


### Documentation

* **assets:** replace banner image with thumbnail in package manifest ([95b89c3](https://github.com/boadij/pi-herdsman/commit/95b89c32f223382758863cb1c1d8c262a5a3a185))

## [0.3.1](https://github.com/boadij/pi-herdsman/compare/v0.3.0...v0.3.1) (2026-09-09)


### Fixes

* **agent-definitions:** support native YAML arrays ([#29](https://github.com/boadij/pi-herdsman/issues/29)) ([6a53ee5](https://github.com/boadij/pi-herdsman/commit/6a53ee5d57621b29ff2cb47d39c9d5dffedb6c1a))


### Documentation

* **validation:** clarify pre-commit validation order and formatting step ([14e8100](https://github.com/boadij/pi-herdsman/commit/14e8100799d5239821eb709060c2d37e3b5bc733))

## [0.3.0](https://github.com/boadij/pi-herdsman/compare/v0.2.1...v0.3.0) (2026-09-09)


### Features

* **placement:** add lead-scoped agent layouts ([#26](https://github.com/boadij/pi-herdsman/issues/26)) ([9414f90](https://github.com/boadij/pi-herdsman/commit/9414f90d586124fabe2d7b839af1c1e6ae5b8e5d))


### Fixes

* **runtime:** improve cross-platform tooling ([#25](https://github.com/boadij/pi-herdsman/issues/25)) ([a834dc4](https://github.com/boadij/pi-herdsman/commit/a834dc46bf89a86a0a6ed2dbd18ddb23fb5e33fb))
* **runtime:** isolate temporary state per user ([#22](https://github.com/boadij/pi-herdsman/issues/22)) ([49657c9](https://github.com/boadij/pi-herdsman/commit/49657c9fbcc1cba9d702dab91f29f5c9f567518f))
* **runtime:** remove shell allowlist ([#24](https://github.com/boadij/pi-herdsman/issues/24)) ([d359dbd](https://github.com/boadij/pi-herdsman/commit/d359dbd1dfb082337d4b8a4132863ea457baa93c))


### Documentation

* **audit:** restrict generalist fallback to read-only tool policy ([fee7fab](https://github.com/boadij/pi-herdsman/commit/fee7fab0a8f8290aa8702963bd26535c4d04b402))


### Other Changes

* **release:** include commit authors ([#27](https://github.com/boadij/pi-herdsman/issues/27)) ([679ddfd](https://github.com/boadij/pi-herdsman/commit/679ddfd13574b0a673d32e904ee750a8eb72b0ca))

## [0.2.1](https://github.com/boadij/pi-herdsman/compare/v0.2.0...v0.2.1) (2026-09-09)


### Fixes

* **presentation:** preserve coordination warnings ([#21](https://github.com/boadij/pi-herdsman/issues/21)) ([1e35604](https://github.com/boadij/pi-herdsman/commit/1e356048931629c6669c93544d010e791064eda8))


### Documentation

* **agent-definitions:** clarify role descriptions and selection boundaries ([38e1236](https://github.com/boadij/pi-herdsman/commit/38e12368aefc1bbe5d6750a28d6eef2ce6303210))

## [0.2.0](https://github.com/boadij/pi-herdsman/compare/v0.1.5...v0.2.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* The `worker` tool is renamed to `agent`, `/workers` command is renamed to `/agents`, definition frontmatter `workers` is renamed to `agents`, error codes `worker_label_exists`/`worker_busy` are renamed to `agent_label_exists`/`agent_busy`, and mailbox protocol V3 is upgraded to V4 under `mailboxes-v4`.

### Features

* **controller:** support session labels and expand inspect context ([#15](https://github.com/boadij/pi-herdsman/issues/15)) ([ac4c94b](https://github.com/boadij/pi-herdsman/commit/ac4c94bfc13e88bb828f90a1278910b315f2da8d))
* **coordination:** track herd run duration ([3229890](https://github.com/boadij/pi-herdsman/commit/3229890533e9da140b87143c362aed76c720d2a4))
* expand chief supervision and worker lifecycle contracts ([91e2a56](https://github.com/boadij/pi-herdsman/commit/91e2a565971d90d81efb0993f80a6460e2a591c5))
* **handoffs:** use Pi-style file framing ([#17](https://github.com/boadij/pi-herdsman/issues/17)) ([816d5af](https://github.com/boadij/pi-herdsman/commit/816d5af8ab1bb07f37da8784479a446a20dc9d20))
* **ui:** improve coordination chat presentation ([a9ec88b](https://github.com/boadij/pi-herdsman/commit/a9ec88b6881e66eb6db9f07029ee9b51ff97c647))
* **ui:** render coordination prose with markdown ([#18](https://github.com/boadij/pi-herdsman/issues/18)) ([8fb6aa4](https://github.com/boadij/pi-herdsman/commit/8fb6aa4ecf7f0b10332ca060fc8628d4498366f0))


### Fixes

* **ci:** reconcile recovered release state ([d1c31e7](https://github.com/boadij/pi-herdsman/commit/d1c31e7ca16cbdd53f4192dae3634c66f71f1d38))
* make chief coordination event-driven ([#9](https://github.com/boadij/pi-herdsman/issues/9)) ([183d809](https://github.com/boadij/pi-herdsman/commit/183d8098836db17d1d8375ad4287c6fa150b1fab))


### Refactoring

* rename managed workers to agents ([#14](https://github.com/boadij/pi-herdsman/issues/14)) ([cd454a1](https://github.com/boadij/pi-herdsman/commit/cd454a11537680b693ec239c6c7c06ad311cc5fc))


### CI

* automate release publication ([786612a](https://github.com/boadij/pi-herdsman/commit/786612a285c53cec852e615328e56bb5113a5728))
* grant release action pull request access ([f1dcc9f](https://github.com/boadij/pi-herdsman/commit/f1dcc9fe621d265ba3aeaf59887a4fcba049bce4))
* simplify release workflow ([d21ef67](https://github.com/boadij/pi-herdsman/commit/d21ef6749399543098604541510a579d305ceb9f))


### Other Changes

* add .local to .gitignore ([e2fdaea](https://github.com/boadij/pi-herdsman/commit/e2fdaea178aba5781814f08120011dba1a5f06fd))

## [0.1.5](https://github.com/boadij/pi-herdsman/compare/v0.1.4...v0.1.5) (2026-09-07)


### Documentation

* add banner image to package metadata ([9e45229](https://github.com/boadij/pi-herdsman/commit/9e45229b313fc146143d91a73176258be959971f))
* improve subagent discoverability ([#5](https://github.com/boadij/pi-herdsman/issues/5)) ([e4339fd](https://github.com/boadij/pi-herdsman/commit/e4339fd1b405d5ab5c30bca73fd94dfab9324bb4))


### CI

* permit release metadata comments ([dd16f8d](https://github.com/boadij/pi-herdsman/commit/dd16f8d7975deedf894d5baf967bd2132e04734a))
* recover interrupted v0.1.4 publication ([cccc3c4](https://github.com/boadij/pi-herdsman/commit/cccc3c41d1ae5cfc3617b07bbb71eeca5e6406e6))

## [0.1.4](https://github.com/boadij/pi-herdsman/compare/v0.1.3...v0.1.4) (2026-09-07)


### CI

* add manual release workflow ([a992304](https://github.com/boadij/pi-herdsman/commit/a992304350bc0940df133eb96a4959afbe99e714))


### Other Changes

* update package-lock.json version to 0.1.3 ([80f450c](https://github.com/boadij/pi-herdsman/commit/80f450cc910bc360289ea463d857c23fcc802658))
