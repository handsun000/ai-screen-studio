# Screen Demo Studio — 세션 인계 메모 (Session Handoff)

> 새 대화창에서 바로 작업을 이어갈 수 있도록 현재 Git 상태, 완료 내역 및 다음 권장 작업을 정리한 문서입니다.

---

## 1. 현재 Git 및 브랜치 상태 (2026-12-07 기준)

* **활성 브랜치**: `groupware` (`v0.3.1` 커밋 정리 완료)
* **로컬 전용 시나리오 폴더 (`.gitignore` 제외)**:
  * `data/ai_gw_ak4/`, `data/merge2/`, `data/unified-search-ai-summary/`, `data/test-2-4-ai-search/`

---

## 2. 최근 완료된 작업 요약 (v0.3.1)

1. **중첩 팝업(2단 이상) 닫기 안정화 및 테스트**:
   * 팝업1 → 팝업2 → 팝업2 닫기 시 직전 부모(`popup1`) 복귀(`recordedPageStack`), 중복 `closePopup` 방지(`skipDuplicateClosePopup`), `pendingPopupSettlement`, `.layer_pop` z-index 스코핑 적용.
2. **영상 합치기 실시간 진행률 & 중지 UI/API 구현**:
   * `ffmpeg -progress pipe:1` 진행률 SSE(`studio-job-progress` / `"video-merge"`)와 병합 드로어/플로팅 도크 중지 버튼 연동.
3. **장문 대본 자막 상단 잘림 해결**:
   * `slideVideoComposer.ts` 자막 스트립 높이를 `320px`(`SUBTITLE_STRIP_HEIGHT`)로 상향 및 초장문 자동 폰트 축소 적용.
4. **표지 슬라이드 사이트 브랜드 일관성 및 비-그룹웨어 범용화**:
   * `resolveCoverSlideCopy(siteBrand)` 도입으로 `buildCoverSlideHtmlDocument`, `mergeAsChaptersVideo`, `fastApplyMergedScenarioNarration`, `narrationService.ts`, `IntroTocOverlay.tsx`, `dashboard/app.js`에서 `"그룹웨어 사용 매뉴얼"` 하드코딩 제거.
   * 기존 캐싱된 그룹웨어 사이트(`gw.bc.ac.kr` 등)의 표지는 동일하게 유지하고, 비-그룹웨어 사이트(`TodoMVC`, `GitHub` 등)는 각 사이트 최초 추출 `manualBadge`가 표지에 반영되도록 개선.

---

## 3. 다음 권장 작업

1. **원격 푸시 / `main` 병합 여부 결정**: `groupware` 브랜치 커밋 확인 후 `origin/groupware` 푸시 및 필요 시 `main` 병합·`v0.3.1` 태그 부여.
2. **대시보드 UI 확인**: 브라우저(`http://localhost:3333`) 새로고침(`Ctrl+R`) 후 병합 진행률 바·중지 버튼 및 브랜드 표지 미리보기 동작 최종 확인.
