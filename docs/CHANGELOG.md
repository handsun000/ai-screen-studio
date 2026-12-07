# Screen Demo Studio — 개발 및 완료 이력 (Changelog)

## v0.3.1 (2026-12-07 · v0.3.0 이후 후속 개선)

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
