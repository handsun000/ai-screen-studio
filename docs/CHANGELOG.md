# Screen Demo Studio — 개발 및 완료 이력 (Changelog)

## v0.4.7 (2026-12-31)

1. **대시보드 현대화 UI/UX 전면 개편 (`dashboard/index.html`, `dashboard/style.css`, `dashboard/app.js`, `dashboard/modules/merge-queue.js`, `dashboard/modules/plan-editor.js`, `dashboard/modules/render-terminal.js`, `dashboard/modules/scenario-list.js`, `dashboard/modules/settings-ai-modal.js`, `dashboard/modules/storage-optimizer.js`, `dashboard/modules/timeline-player.js`)**:
   * 상단 통합 바(1줄 52px + 환경 상태 팝오버), 시나리오 라이브러리 3줄 슬림화·필터 팝오버·합치기 문구 정돈으로 시각적 복잡도 축소
   * 스튜디오 커스텀 비디오 컨트롤·대본 인스펙터 위계·내용 길이 맞춤 초 입력·줌 연동 타임라인 칩, 플랜 편집기 인라인 후속 대기 배지(`+ 후속 대기`)·`⋯ 보호 · 복원 · 비우기` 메뉴, 작업 진행 현황 제자리 탭(`실시간 진행 내역` / `상세 로그`) 적용
2. **라이트 모드 가독성 및 완성도 개선 (`dashboard/index.html`, `dashboard/style.css`, `dashboard/modules/render-terminal.js`)**:
   * 영상 스튜디오 빈 플레이어 안내 문구·아이콘에 고대비 다크 슬레이트 톤을 고정해 라이트 모드에서도 선명하게 표시
   * 작업 완료 카드 하단의 중복 버튼 및 불필요한 여백을 제거하고, 라이트 모드 파스텔 버튼·의도 칩 테두리 대비를 보강
3. **스포이드 엔터 입력·로딩 감지 안정화 (`src/services/actionRecorderService.ts`, `src/services/recorder/loadingUtils.ts`, `scripts/record.ts`, `scripts/test-core-safety.ts`)**:
   * 폼 입력 후 `Enter` 제출 시 발생하는 브라우저 암묵적 클릭(고스트 클릭) 차단 및 일반·채팅 `<textarea>` 줄바꿈/제출 자동 판별 적용
   * 지연 로딩 썸네일(`.is-loading`)로 인한 25초 오탐 로딩 대기 해소 및 `tsx` 환경 안전 평가 전환, 회귀 가드(`test:core [20/20]`) 추가

## v0.4.6 (2026-12-30)

1. **업데이트 안내 창 디자인 전면 개선 및 불필요한 버튼 제거 (`dashboard/index.html`, `dashboard/style.css`, `dashboard/modules/app-update.js`, `.github/workflows/release.yml`)**:
   * 업데이트 릴리스 노트에 GitHub 주소·원시 HTML 태그·개발용 파일명이 노출되지 않도록 정제하고, 한국어 변경 내역을 깔끔한 제목·목록 스타일로 표시
   * 일반 사용자 화면에서 불필요한 `시뮬레이션 테스트` 버튼을 제거하고 창 너비·스크롤 영역을 개선해 변경 내역을 한눈에 확인 가능
2. **실제 다운로드 취소 및 오류·정체 감지 강화 (`scripts/desktop-preload.cjs`, `scripts/desktop-main.cjs`, `dashboard/modules/app-update.js`, `scripts/test-auto-updater.ts`)**:
   * 다운로드 진행 중 언제든 중단할 수 있는 `다운로드 취소` 버튼(`CancellationToken` 연동)과 `백그라운드에서 받기` 동작 추가
   * 용량·속도(`MB / 전체 MB · MB/s`) 실시간 표시, 20초 정체 감지, 오류 원인을 쉬운 한국어로 안내하는 경고 배너(404·해시 불일치·시간 초과·네트워크 오류) 및 `다시 시도` 복구 지원

## v0.4.5 (2026-12-30)

1. **설치 파일명 공백 제거 및 `latest.yml` 1:1 일치 보장 (`electron-builder.yml`, `.github/workflows/release.yml`)**:
   * `win.artifactName: "Screen-Demo-Studio-Setup-${version}.${ext}"` 고정으로 `gh release create`(점 치환)와 `electron-builder`(하이픈 치환) 간 404 불일치를 근본 차단
   * CI 업로드 직전 파일명 공백 부재 및 `dist/latest.yml` `url:` ↔ 실제 `.exe`/`.blockmap` 파일명 일치 검증 추가
2. **업데이트 모달 HTML 릴리스 노트 정제 (`dashboard/modules/app-update.js`, `scripts/test-auto-updater.ts`)**:
   * `electron-updater`가 HTML로 전달하는 릴리스 노트의 원시 태그(`<p>`, `<strong>`, `<a>` 등)를 안전하게 정규화·이스케이프해 깔끔한 텍스트/링크로 표시 + `test:update [6/6]` 회귀 가드 확장

## v0.4.4 (2026-12-30)

1. **단일 GitHub Release 원자적 업로드 (`.github/workflows/release.yml`)**:
   * `electron-builder --win --publish never`로 `.exe` · `.exe.blockmap` · `latest.yml` 3개 파일을 모두 생성·검증한 뒤 `gh release create`(또는 기존 릴리스 시 `gh release upload --clobber`)로 **단일 릴리스에 한 번에 업로드**하여 중복 릴리스 생성 및 `.blockmap` 404 차단
2. **Antigravity 스타일 인앱 자동 업데이트 강화 (`scripts/desktop-main.cjs`, `dashboard/modules/app-update.js`)**:
   * 앱 시작 4초 후 1회 체크에 더해 **15분 주기 자동 체크** 및 **창 포커스 복귀 체크(5분 쿨다운)** 추가(웹 모드 동일 적용)
   * 다운로드 오류(`status === "error"`) 시 `0%` 멈춤 대신 오류 안내 및 `다시 시도` 복구 지원, 웹 모드에서 실제 새 버전일 때 실제 `.exe` 다운로드 링크(`downloadUrl`) 연결
3. **자동 업데이트 회귀 가드 확장 (`scripts/test-auto-updater.ts`)**:
   * `[6/6]` 추가 — CI 단일 릴리스 업로드 · 주기 체크 · 오류 복구 · 실다운로드 검증

## v0.4.3 (2026-12-30)

1. **AI 대본 재생성 시 블러 이중 시프트(Double-Shift) 버그 수정 (`narrationService.ts`, `slideVideoComposer.ts`, `scripts/record.ts`)**:
   * `generateNarrationScript`에서 기존 영상 오프닝 길이(`_prevVideoBakedIntroMs`)를 보존하고 `bakeOpeningSlideIntoRecording`·`ensureSyncedPureBody`에서 대본 큐 기준점(`prevCueOffsetMs`)과 영상/블러/세그먼트 기준점(`prevVideoIntroMs`)을 분리해 오프닝 길이가 바뀌어도 기존 블러 위치가 1:1 유지되도록 수정 + `test:core [18/18]` 회귀 가드 추가
2. **본문 기준 블러 변경 감지 & 상단 배너 렌더 분기 (`partialBlurRenderer.ts`, `renderRunner.ts`, `dashboard/app.js`, `scripts/dashboard-server.ts`)**:
   * `areBlurRegionsBodyEqual()` 도입으로 오프닝 길이 변화에 따른 블러 변경 오탐을 제거하고, 실제 블러 변경 시 상단 배너 버튼을 `블러 적용 MP4 렌더링`(`POST /api/render/start`)으로 분기 + `test:core [19/19]` 회귀 가드 추가
3. **플로팅 챕터 합치기 패널 & `Tab 3` 병합 상세 모니터 통합 (`dashboard/index.html`, `style.css`, `app.js`, `merge-queue.js`, `render-terminal.js`, `brand-toc-editor.js`, `video-cut-editor.js`, `videoEditorService.ts`, `dashboard-server.ts`)**:
   * `#video-merge-drawer`를 좌측 시나리오 라이브러리 우측 플로팅 패널로 분리(목록 높이 100% 유지, `✕`/`Esc` 닫기, 버튼 오버플로우 해소), 패널 내 중복 진행바 제거, 하단 도크 `[상세]` 및 `Tab 3` 5단계 스텝퍼·로그·중지 UI 통합
4. **사용자 매뉴얼 최신화 (`docs/USER_MANUAL.md`, `docs/USER_MANUAL.html`, `docs/manual-images/06-*.png`, `08-*.png`)**:
   * 신규 플로팅 합치기 패널·`Tab 3` 병합 상세 모니터 스크린샷 교체 및 블러 자동 정렬 안내 반영

## v0.4.2 (2026-12-30)

1. **내용 해시 기반 불변 TTS 음성 & 자동 복구 가드 (`scripts/synthesize-tts.py`, `narrationService.ts`, `slideVideoComposer.ts`, `renderRunner.ts`)**:
   * 순번 기반 `cue-XX.mp3`를 `tts-<sha1_12>.mp3` / `ins_tts-<sha1_12>.mp3`로 전환해 끼워넣기·컷·되돌리기 시 대본 음성 밀림·겹침을 원천 차단
   * `hasCorruptedOrMissingNarrationAudio()` 공용 가드로 레거시 순번 밀림·누락·길이 불일치를 자동 감지·재합성 복구 및 재녹화 시 stale 오프닝 플래그 초기화(`recEqualsBody` 가드)
2. **투명 호버 전용 버튼 자동 선노출 (`src/services/recorder/hoverRevealUtils.ts`, `scripts/record.ts`)**:
   * `opacity: 0` 호버 전용 버튼을 클릭 직전 자동 호버로 노출시킨 뒤 클릭(`boundingBox` 갱신), 일반 버튼은 `0ms` 즉시 바이패스
3. **병합 영상(`chapters`) 2차 컷 길이 유실 수정 및 도구·플래너 버그 수정 (`videoEditorService.ts`, `slideVideoComposer.ts`, `scripts/verify-sync.ts`, `geminiPlanner.ts`)**:
   * `buildFfmpegCutOrExtendArgs`를 구간별 입력 시크(`-fflags +genpts`, `asetpts=PTS-STARTPTS,aresample=...:async=1`)로 전환하고 `fastApplyMergedScenarioNarration`에 MPEG-TS `-muxdelay 0 -muxpreload 0`, `-avoid_negative_ts make_zero` 적용으로 병합 영상 2차 컷 시 약 21.6초 프레임 손실 해소
   * `verify-sync.ts` 격리 스테이징·`inputProps`·`videoTimeMsToCompTimeMs` 매핑·비정상 종료 코드 수정 및 `parseAndRepairJson` 문자열 안전 트레일링 콤마 제거·LIFO 닫힘 복구
4. **프런트엔드 안정성 하드닝 (`dashboard/app.js`, `dashboard/modules/scenario-list.js`, `dashboard/modules/settings-ai-modal.js`)**:
   * `loadScenarioIntoEditor()` 요청 순번 가드(`editorLoadSeq`) 추가로 빠른 연속 전환 경합 방지, `Escape` 키로 `#storage-optimizer-drawer` 닫기, AI 모드 카드 라벨/키 미리보기 `escapeHtmlAttr` 적용
5. **일반 사용자 매뉴얼 및 CI 안전 회귀 가드 (`docs/USER_MANUAL.md`, `docs/USER_MANUAL.html`, `docs/manual-images/`, `scripts/test-core-safety.ts`)**:
   * Windows `.exe` 사용자 눈높이의 Markdown 및 오프라인 단일 파일 인터랙티브 HTML 매뉴얼(실제 UI 스크린샷 8장 내장) 추가
   * 영구 회귀 가드 `test:core [15/15]~[17/17]`(CI 환경 자동 폴백 포함) 및 `test:selectors [8/8]` 추가

## v0.4.1 (2026-12-26)

1. **범용 셀렉터 및 모달·ARIA 일반화 (`actionRecorderService.ts`, `planSanitizer.ts`, `scripts/record.ts`)**:
   * 태그 비의존 행 스코핑, 동적 깊이 탐색, 좌표 타이브레이커 및 모달·ARIA 속성 범용화로 그룹웨어/외부 SPA 환경 모두에서 클릭 대상 1:1 재현 정확도 향상
2. **10개 도메인 1차 전수 점검(30건) 및 2차 적대적 재점검(5건) 보안·안정성 강화**:
   * `configManager.ts` `getSafeConfig()` 원본 API 키 4종 평문 반환 차단 및 대시보드 UI/JSON(`studio-state.js`, `plan-editor.js`, `timeline-player.js`, `app.js`)·외부 LLM 프롬프트(`elementSelfHealer.ts`, `narrationService.ts`) 비밀번호 마스킹 적용
   * `scripts/dashboard-server.ts` 라우트 가드 보강(`DELETE /api/scenarios/:slug/snapshots/:snapshotId` `423`, `POST /api/render/stop` `400`, `POST /api/site-brands/:slug` `400`/`423`, `POST /api/scenarios/generate` `400`)
   * `elementSelfHealer.ts` 그룹웨어 카탈로그 조건부 주입(`shouldIncludeGroupwareCatalogForHealer`) 및 `src/services/`·`dashboard-server.ts` 런타임 `spawn`/`spawnSync`/`execSync` 전체 `windowsHide: true` 적용
   * `scripts/test-safety-guard.ts`에 4종 영구 회귀 가드(`[6/9]`~`[9/9]`) 추가
3. **범용 오프닝 내레이션 프롬프트 개선 (`src/services/narrationService.ts`)**:
   * 기관명/사이트명 중복 제거, 실제 진입 기능명 우선, 동사 중심 구어체 및 유의어 반복 금지 규칙 반영
4. **GitHub Actions Windows 인스톨러(`.exe`) CI 빌드 수정 (`.github/workflows/release.yml`, `scripts/test-core-safety.ts`, `scripts/bundle-resources.ts`)**:
   * 클린 CI 러너에서 `.gitignore` 대상 `output/` 부재로 `npm run test:core`가 실패하던 `ENOENT` 수정(`mkdirSync(path.dirname(tmpOutPath), { recursive: true })`)
   * `bundle-resources.ts`에서 `PLAYWRIGHT_BROWSERS_PATH` 환경변수 우선 탐색 지원 및 `release.yml` Step 5에 `npm run test:safety` 게이트 추가
   * `bundle-resources.ts` Windows CI `tar -xf` 압축 해제(`pwsh Expand-Archive` 폴백 + `python.exe` 존재 가드 + `windowsHide: true`) 적용으로 `windows-latest` 러너의 PowerShell 5.1/7 `ExtractToDirectory` 오버로드 충돌 해결
5. **재생 엔진 가상 클래스 보존 · 다중 매칭 뷰포트 우선 · Tab 1/Tab 2 번호 통일 (`scripts/record.ts`, `src/services/recorder/selectorUtils.ts`, `src/services/actionRecorderService.ts`, `dashboard/modules/timeline-player.js`)**:
   * 표준 CSS `:last-of-type`/`:first-of-type`/`:last-child`/`:first-child` 보존, 스크롤 컨테이너·뷰포트 교차 + `clickCoords` 우선 다중 매칭 선택, 긴 반복 카드(`>75% vh`) 스포이드 스코핑 지원 및 `Moment.planStepIndex` 기반 Tab 1↔Tab 2 단계 번호 1:1 통일

## v0.4.0 (2026-12-18)

1. **프론트엔드 대규모 모듈 분해 및 시간축 단일화 (`dashboard/app.js` → `dashboard/modules/*`, `scripts/test-timeline-parity.ts`)**:
   * 10,824줄 거대 파일이던 `dashboard/app.js`를 1,366줄 오케스트레이터로 슬림화하고 15개 ES 모듈(`studio-state.js`, `timeline-adapter.js`, `settings-ai-modal.js`, `scenario-list.js`, `merge-queue.js`, `video-cut-editor.js`, `timeline-player.js`, `brand-toc-editor.js`, `narration-studio.js`, `plan-editor.js`, `render-terminal.js` 등)로 분리
   * `dashboard/modules/timeline-adapter.js`를 프론트엔드 시간축·카메라 좌표 계산의 단일 진실 원천으로 도입해 `isMergedScenario` 중복 판별을 제거하고, `scripts/test-timeline-parity.ts`(`npm run test:timeline`)로 `FrameMapper.ts`와의 1:1 동치성 검증
   * `scripts/test-core-safety.ts` `[14/14]`에 TypeScript AST 미정의 식별자 검사 외에 `getElementById` ↔ `index.html` / JS 템플릿 1:1 DOM ID 계약 가드 추가
2. **UI/UX 디테일 전면 고도화 (`dashboard/`, `NarrationTrack.tsx`, `slideVideoComposer.ts`, `partialBlurRenderer.ts`)**:
   * 3개 탭 전반의 툴바 버튼 위계 재정립 및 `1280×800`/`1440×900` 텍스트 잘림·클리핑 해소
   * 타임라인 플레이헤드 드래그 핸들·실시간 시간 배지 스크러빙, 자막 위치(상/중/하)·정렬(좌/중/우)·크기·색상·배경 투명도·90% 안전 영역 커스터마이징 및 자막/UI 설정 초기화 추가
   * 20분급 장시간 시나리오 대본 구간 분할 리사이징 58배 최적화, 인라인 대기 편집(`plan-editor.js`), 2줄 챕터 칩, 새로고침 시 시나리오 자동 선택 제거 및 로그인 세션 모달 단순화
3. **`🎯 영상 의도` End-to-End 파이프라인 및 친화형 `용어·말투` 드로어 (`src/types.ts`, `scenarioManager.ts`, `narrationService.ts`, `dashboard/`)**:
   * `BrowsePlan.videoIntent` 추가 및 `browse-plan.json` ↔ `narration.json` 양방향 동기화, 4종 원클릭 목적 칩, `resolveEffectiveVideoIntent` / `buildVideoIntentPromptBlock` 회귀 테스트(`test:narration` Section 6) 구현
   * `스타일 학습`을 `용어·말투`로 개편해 용어 치환 표·프리셋 칩·접이식 수정 예시 관리 지원
4. **Tab 3 `녹화 진행 현황` 진행률 중심 모니터 개편 (`render-terminal.js`, `recordRunner.ts`, `dashboard/index.html`, `style.css`)**:
   * 상단 고정 헤더, 5열 단계 카드(단계별 소요 시간 및 `--skip-narration --skip-slide` 4단계 `건너뜀` 정확 판별), 사용자 친화적 실시간 진행 내역 피드, 완료 결과 요약 카드, 실패 시 자동 펼침/스크롤 상세 로그 드로어 적용 및 `recordRunner.startRecord()` 즉시 `running` SSE 발행
5. **병합 영상 프레임 정밀 블러 베이킹 (`src/services/slideVideoComposer.ts`)**:
   * `applyMergedBlurRegionsToMp4`에서 `-noaccurate_seek -ss` + `-frames:v` 기반 구간별 프레임 수 검증 및 전체 오디오 1:1 무손실 먹싱(`-map 0:v:0 -map 1:a? -c copy`) 적용으로 2배 재생·블러 길이 오차 해결
6. **스튜디오 7-Phase 디테일 개선 · 클립 끼워넣기 · 선택 구간 복구 (`videoEditorService.ts`, `dashboard/`)**:
   * 녹화본 중간에 다른 시나리오 클립(전체/부분)을 끼워넣는 `insert-clip` 및 대본·블러 동반 이식·선택 복구(`test:insert`, `test:cut`) 지원
   * 브라우징 플랜 편집기 내 시나리오별 `recordOptions`(대본/슬라이드 생성 여부) 분리 및 인라인 고정 진행바 적용
7. **GitHub Actions Windows 릴리스 자동화 & `README.md` 전면 개편 (`.github/workflows/release.yml`, `README.md`)**:
   * 태그(`v*`) 푸시 시 `bundle:resources` + `verify:package` + `electron-builder --win --publish always`로 Windows NSIS 인스톨러 자동 배포 구성

## v0.3.1 (2026-12-07~2026-12-14 · v0.3.0 이후 후속 개선)

1. **중첩 팝업(2단 이상) 닫기 및 모달 스코핑 안정화 (`actionRecorderService.ts`, `scripts/record.ts`)**:
   * 스포이드 녹화 중 팝업1 → 팝업2 구조에서 팝업2 닫기 시 `mainPage`가 아닌 직전 부모 창(`popup1`)으로 포커스를 복귀하도록 `recordedPageStack` 및 `removePageAndFocusParent` 도입
   * 웹페이지 자체 닫기/확인/취소 버튼 `click` 직후 창이 스스로 닫힐 때 중복 `closePopup` 기록 억제(`lastEventOnPage`) 및 재생 시 후속 액션이 현재 창을 가리키면 중복 닫기를 건너뛰는 `skipDuplicateClosePopup` 방어 추가
   * `context.on("page")` 초기화 레이스 방어(`pendingPopupSettlement`) 및 모달 `z-index` 탐색 대상에 `.layer_pop:visible` 포함 (`scripts/test-core-safety.ts` `[10/11]` 회귀 테스트 추가)
2. **영상 합치기 실시간 진행률 및 중지 기능 (`videoEditorService.ts`, `dashboard-server.ts`, `dashboard/`)**:
   * `mergeRenderedVideos` / `mergeAsSingleVideo` / `mergeAsChaptersVideo` / `concatClipsFastOrReencode`에 `ffmpeg -progress pipe:1` 기반 진행률(`onProgress`)과 프로세스 트리 중지(`stopActiveMerge`, `POST /api/video-edit/merge/stop`) 연동
   * `/api/record/stream` SSE `studio-job-progress` (`jobType: "video-merge"`)로 병합 드로어(`#video-merge-progress-wrap`, `#btn-stop-video-merge`) 및 우측 하단 플로팅 도크(`#background-render-dock`) 실시간 연동 (`GET /api/video-edit/merge/status` 라우트 순서 보정 포함)
3. **빠른 재합성 자막 스트립 상단 잘림 해결 (`slideVideoComposer.ts`)**:
   * `renderSubtitleStripsBatch` 및 호출부 3곳(`fastApplyMergedScenarioNarration`, `fastApplyNarrationToRenderedMp4`, GOP 부분 재합성)의 고정 스트립 높이를 `180px` → `SUBTITLE_STRIP_HEIGHT = 320px`로 상향하고, 초장문 대본 시 자동 폰트 축소(`27px` → 최소 `18px`) 안전장치 추가
4. **표지 슬라이드 사이트 브랜드 일관성 및 비-그룹웨어 범용화 (`slideVideoComposer.ts`, `videoEditorService.ts`, `siteBrandService.ts`, `narrationService.ts`, `IntroTocOverlay.tsx`, `dashboard/app.js`)**:
   * `resolveCoverSlideCopy(siteBrand)`를 도입하여 통합 병합 표지(`buildCoverSlideHtmlDocument` 및 `mergeAsChaptersVideo` / `fastApplyMergedScenarioNarration`)에서 `"그룹웨어 사용 매뉴얼"` 하드코딩을 제거하고 `data/_site_brands/<host>/brand.json`에 최초 추출·캐싱된 `siteBrand.manualBadge`·`siteBrand.siteName`을 그대로 유지·표시
   * 기존 그룹웨어 사이트(`gw.bc.ac.kr` 등)의 표지·음성 문구는 동일하게 보존하면서 비-그룹웨어 사이트(`TodoMVC`, `GitHub` 등)는 사이트별 배지와 범용 부제로 표시되도록 개선 (`scripts/test-core-safety.ts` `[11/11]` 회귀 테스트 추가)
5. **AI CLI 기본 모델 및 로컬 시나리오 정리 (`aiClient.ts`, `dashboard/app.js`, `.gitignore`)**:
   * NAON CODE 기본 모델 ID를 `qwen38-fn-NAON`으로 정렬하고 로컬 작업용 시나리오 폴더(`data/ai_gw_ak*/`, `data/merge2/`, `data/unified-search-ai-summary/`) `.gitignore` 추가
6. **대시보드 대본 편집 레이아웃 안정화 (`dashboard/index.html`, `dashboard/style.css`, `dashboard/app.js`, `scripts/dashboard-server.ts`)**:
   * 대본 편집 영역 스크롤/너비/레이아웃 겹침 및 반응형 안정화
7. **범용 로딩 스피너 완료 대기 및 장시간 로딩 자동 컷 (`src/services/recorder/loadingUtils.ts`, `scripts/record.ts`, `src/services/videoEditorService.ts`)**:
   * `click`/`navigate`/`wait` 단계 범용 로딩 감지·완료 대기 및 나레이션 생성 전 장시간 로딩 구간(`isFreshBodyRecording`) 자동 컷·민감요소 키프레임 보정(`scripts/test-core-safety.ts` `[12/13]` 회귀 테스트 추가)
8. **`.env` 기반 헤드리스 세션 자동 갱신 (`src/services/authManager.ts`, `scripts/record.ts`, `scripts/dashboard-server.ts`)**:
   * 세션 만료 시 `.env`의 `AUTO_LOGIN_HOST`/`AUTO_LOGIN_USER`/`AUTO_LOGIN_PASSWORD`로 헤드리스 자동 로그인(`tryAutoLoginWithEnv`) 우선 수행(`scripts/test-core-safety.ts` `[13/13]` 회귀 테스트 추가)
9. **블러 자동 저장 및 오프닝 인트로 구간 보정 (`dashboard/modules/blur-editor.js`, `src/services/slideVideoComposer.ts`, `src/services/videoEditorService.ts`)**:
   * 블러 영역 편집 시 400ms 디바운스 자동 저장 및 렌더링 모드/원본 모드 시간 동기화(`rawMsToPlayerSec`) 보강, 오프닝 인트로 합성 시 기존 블러 키프레임 시프트(`shiftBlurRegionsByMs`) 및 `extendVideoSegment` 인트로 중복 시프트 방지
10. **드래그 앤 드롭 팔레트 가드 및 붙여넣기 이벤트 동기화 (`scripts/record.ts`)**:
    * `dragAndDrop` Sortable 보정 시 `.ui-draggable` 클론 팔레트 아이템(스마트워크 폼 디자이너 툴바 등)을 캔버스로 이동시키지 않도록 가드 추가
    * `performIsolatedPaste` 실행 후 `keyup`/`input`/`change` 이벤트를 발행해 `mentiony-content` 등 `contenteditable` 위젯의 전송 버튼 활성 상태가 즉시 동기화되도록 보완
11. **`planSanitizer.ts` 기능성 hover 및 타임라인/옵션 클릭 보존 (`src/services/planSanitizer.ts`)**:
    * hover 후 숨겨진 버튼이 노출되는 **hover-to-reveal** 패턴(`button._setup` 등)과 `smwTimeLine`/기능성 컨트롤 클릭이 무의미한 동작으로 제거되지 않도록 보존
12. **실제 이동량 기반 중첩 스크롤 감지 및 `iframe` 좌표 보정 재생 (`src/services/actionRecorderService.ts`, `scripts/record.ts`, `scripts/test-scroll-capture.ts`)**:
    * 휠 제스처 시작~종료 시 조상별 `scrollTop` 실제 변화량을 측정해 실제 움직인 스크롤 컨테이너(또는 프레임 루트)를 정확히 기록하고 일회성 속성(`data-message-id` 등)을 셀렉터에서 제외
    * `case "scroll"` 재생 시 `action.iframe`의 화면 `boundingBox()`를 반영해 마우스 좌표를 `iframe` 내부로 정확히 변환하고 대상 프레임 내부의 방향별 스크롤 가능 조상만 조작하도록 보완
13. **로컬 CLI 타임아웃 상향 및 실시간 자가 치유 선택 CLI 고정 (`src/services/aiClient.ts`, `src/services/elementSelfHealer.ts`, `src/services/narrationService.ts`, `src/services/geminiPlanner.ts`, `src/services/siteBrandService.ts`)**:
    * `naoncode` 최소 240s·`ollama` 최소 180s·대본/플래너 300s로 CLI 응답 대기 시간을 상향하고, 실시간 자가 치유에 `disableCliFallback: true`를 적용해 선택한 CLI만 일관되게 호출하도록 개선

## v0.3.0 주요 업데이트

1. **스포이드·녹화 엔진 정밀도 고도화 (`actionRecorderService.ts`, `scripts/record.ts`)**:
   * 범용 `paste` 캡처(웹한글/캔버스 IME 프록시 및 `preventDefault` `contenteditable` 포함) 및 동일 에디터 이중 `type`/줄 누락 병합
   * `Shift+Enter` 다중 줄 프롬프트 줄바꿈(조기 전송 방지), `iframe` 얇은 스크롤바(`#hcwoViewScroll`) 보정, 범용 더블클릭(`dblclick`) 감지
2. **격리 가상 클립보드 복사·붙여넣기 (`scripts/record.ts`)**:
   * 호스트 OS 클립보드를 건드리지 않고 페이지 내 `writeText` / `write` / `execCommand('copy')` / `copy` 이벤트를 격리 가로채어 최신 복사 내용을 한 번에 붙여넣기(미감지 시 시연 텍스트 Fallback)
3. **대본 스튜디오 무음 홀드 & 중간 시점 정지 홀드 (`narrationService.ts`, `NarrationTrack.tsx`, `dashboard/app.js`)**:
   * 큐 내부 지정 시점 홀드(`holdStartVideoMs`/`holdEndVideoMs`), 대시보드 정밀 홀드 스냅 재생, 빈 대사 무음 홀드(`holdAtStart`) 유지 및 `⏸️ 무음 홀드` 배지 지원
4. **다중 구간 일괄 잘라내기 (`videoEditorService.ts`, `dashboard-server.ts`, `dashboard/`)**:
   * 타임라인에서 여러 삭제 구간을 대기 목록(`+ 목록 담기`)에 누적해 단일 FFmpeg `concat`으로 일괄 삭제 및 모멘트·대본·블러·고속 렌더 리플 동기화

## v0.2.0 주요 마일스톤 ([1번]~[19번] 완료 내역)

1. **스포이드 1:1 정밀 캡처 (`actionRecorderService.ts`) & `planSanitizer.ts`**: `verifyAndRankCandidatesInLiveDom`, 트리/형제 스코핑, 자식 핑거프린팅, 에디터 템플릿 보존, `selectOption`, `upload`, `rightclick`, 스크롤바 오탐 차단, `windowBounds`, HUD 회피 완비.
2. **멀티창 팝업(`pageStack`) 보존 & 모달 제어 (`scripts/record.ts`)**: 모달 닫힘 복구(`autoRecoverActiveModals`), 로그인 시연 보존, 동적 항목 텍스트 우선 매칭 (`taskboard` 324모멘트 자가 치유 0건 검증).
3. **대시보드 `🔌 API / 💻 CLI` 원클릭 전환 시스템 (`src/services/aiClient.ts`)**: `Antigravity CLI` · `NAON CODE (naoncode)` · `Claude Code` · `Gemini` · `Codex` · `Ollama` · `Copilot` 및 다중 AI API(`Gemini`/`OpenAI`/`Anthropic`/`Custom`) 연동.
4. **시나리오별 완전 격리 백그라운드 렌더링 (`renderRunner.ts`)**: 플로팅 도크(`#background-render-dock`), `30/60fps` 선택, 구간 잘라내기(`✂️`)/챕터 합치기(`🔗`)/시나리오 삭제(`🗑️`) 구현.
5. **병합 시나리오 전 구간 재합성 & 동적 챕터 바로가기 탭 (`#narration-chapter-tabs-bar`)**.
6. **시나리오 라이브러리 도메인별 그룹화 및 도메인 필터링 (`#scenario-domain-chips`)**.
7. **4단 멀티트랙 타임라인 분리 + `Ctrl + 휠` 줌 + 타임라인 ↔ 대본 양방향 점프 + 오프닝 슬라이드 싱크 보정**.
8. **사이트 브랜드(테마 색상·로고·기관명) 상위 도메인 자동 상속 및 대시보드 UI (`#narration-site-brand-bar`)**.
9. **플레이어 상태 배지 명확화 및 미반영 대본 알림 배너 (`#narration-unapplied-banner`)**.
10. **디스크 용량 최적화 (`storageOptimizerService.ts`, NTFS 하드링크 중복 제거 드로어 `#storage-optimizer-drawer`)**.
11. **통합 헬스체크 (`npm run doctor` / `npm run doctor:fix`, `scripts/doctor.ts`)**.
12. **단독 실행 인스톨러(`.exe`) 배포 패키징 (`electron-builder.yml`, `scripts/bundle-resources.ts`, `scripts/bundled-env.cjs`)**.
13. **스마트 영상 병합 & 슬라이드 분기**: `✨ 단일 영상 완성` 및 `📚 챕터별 종합본` 선택 UI·엔진 분기.
14. **인앱 자동 업데이트 시스템**: 우측 상단 위젯(`#app-update-widget`), `electron-updater` & GitHub Releases 연동(`npm run test:update`).
15. **미설치 AI CLI 자동 설치**: `#pill-ai` 모달 미설치 CLI 원클릭 글로벌 패키지 자동 설치(`cliInstallerService.ts`, `npm run test:cli`).
16. **범용 URL 라우팅 원상 복구**: 레거시 기본 경로 강제 주입 삭제, 모든 외부 사이트·그룹웨어가 입력 URL 그대로 정상 리다이렉트를 따르도록 개선.
17. **비-그룹웨어 사이트 & 5분급 가혹 E2E 검증**: Google, Naver, 나무위키, 위키백과, GitHub, TodoMVC, Bootstrap 5 모달 녹화·컷편집·병합·렌더링(`output/hardcore-master-guide.mp4`) 검증.
18. **영상 부분 블러 및 민감 정보 선택 마스킹 시스템**: Remotion 비파괴 오버레이(`BlurOverlay.tsx`), 카메라 줌인 1:1 좌표 추적, 실시간 DOM 민감요소 추적, 대시보드 선택형 팝업 모달(`#modal-sensitive-detect-overlay`) 및 프레임 검증(`npm run test:blur`).
19. **스포이드 마우스 휠 스크롤 실시간 감지 및 재생 연동**: 실시간 브라우저 `wheel` 디바운스 감지, 연속 스크롤 병합, `record.ts` 1:1 재현 및 스토리보드 UI 편집(`npm run test:scroll`).
