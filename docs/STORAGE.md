# 로컬 저장 구조 (v1)

CollegeHelper를 홈서버용 HTTP 서비스에서 사용자 컴퓨터에서 도는 로컬 MCP로 옮기면서 정한 캐시·저장 규칙입니다.

## 결정 사항

| 항목 | 결정 |
|---|---|
| 원본 PDF | 전부 로컬에 보관 (페이지 이미지는 로컬 PDF에서 바로 렌더링) |
| 텍스트 단위 | 페이지별 저장 |
| 검색 | 포함. v1은 DB 없이 페이지 텍스트를 메모리에서 부분 문자열 검색 |
| 캐시 갱신 | 포함. 판단 기준은 HY-ON 실제 응답을 감사한 뒤 결정 (`freshness` 자리만 마련) |
| 스캔본 | OCR 없음. 텍스트가 없는 페이지는 `kind: "empty"`로 표시하고 이미지로 보게 함 |
| 브라우저 | 처음 받을 때만 실행, 일정 시간(기본 5분) 안 쓰면 종료 |
| 폴더 구분 | 과목 단위까지만. 출처(강의자료실/모듈)는 폴더가 아니라 필드로 구분 |
| Canvas 응답 | 우리가 정한 필드(도구가 읽음) + 원본 보관(`canvasRaw`, 참고용) 두 층 |

## 데이터 폴더 위치

플러그인 설치 폴더(`${CLAUDE_PLUGIN_ROOT}`)는 업데이트 때 바뀌므로 쓰지 않습니다. 아래 순서로 첫 번째로 정해진 곳을 씁니다.

1. 환경 변수 `COLLEGEHELPER_DATA_DIR`
2. `${CLAUDE_PLUGIN_DATA}` (Claude Code 플러그인으로 실행될 때)
3. OS 앱 데이터 폴더
   - macOS: `~/Library/Application Support/CollegeHelper`
   - Linux: `$XDG_DATA_HOME/collegehelper` 또는 `~/.local/share/collegehelper`
   - Windows: `%APPDATA%\CollegeHelper`

폴더 권한은 `0o700`, 파일은 `0o600`. 토큰은 이 폴더에 절대 저장하지 않습니다(OS 키체인).

## 폴더 구조

```text
<DATA_DIR>/
└─ course-<courseId>/
   ├─ course.json
   ├─ materials.json
   ├─ course-resource-<resourceId>/      강의자료실 자료
   │  ├─ source.pdf
   │  ├─ pages.json
   │  └─ meta.json
   └─ module-item-<moduleItemId>/        주차별 모듈 자료
      ├─ source.pdf
      ├─ pages.json
      └─ meta.json
```

- 폴더 이름은 제목이 아니라 ID로 짓습니다. 제목은 중복·변경·특수문자 문제가 있습니다.
- 자료 폴더 이름은 `resourceLocator`의 `:`를 `-`로 바꾼 값입니다. (`course-resource:678` → `course-resource-678`)
- 자료를 찾는 일은 폴더 탐색이 아니라 `materials.json`이 담당합니다.

## 공통 규칙

- 모든 JSON 파일에 `schemaVersion`을 둡니다. 형식이 바뀌면 숫자를 올리고, 읽을 때 버전이 다르면 다시 만듭니다.
- 쓰기는 임시 파일에 쓴 뒤 `rename`으로 교체합니다. 중간에 꺼져도 반쯤 쓰인 파일이 남지 않습니다.
- 시각은 ISO 8601, 시간대 포함 (`2026-11-29T13:59:00+09:00`).
- 텍스트는 저장 전에 유니코드 NFC로 정규화합니다. (한글 자모 분리 방지, 검색 일관성)

## course.json

사람이 읽을 과목 정보입니다.

```jsonc
{
  "schemaVersion": 1,
  "courseId": "12345",
  "name": "객체지향개발론",
  "courseCode": "…",
  "term": "2026-2",
  "canvasBaseUrl": "https://…",
  "updatedAt": "2026-11-29T13:59:00+09:00"
}
```

## materials.json

과목의 자료 전체 목록입니다. 도구가 가장 먼저 읽는 파일이고, Claude가 "이 과목에 무엇이 있고, 무엇을 열어야 하는지" 판단하는 근거입니다. 그래서 판단에 필요한 것만 짧게 담습니다. 본문 텍스트는 넣지 않습니다.

```jsonc
{
  "schemaVersion": 1,
  "courseId": "12345",
  "listedAt": "2026-11-29T13:59:00+09:00",   // LMS에서 목록을 마지막으로 받은 시각
  "materials": [
    {
      "resourceLocator": "course-resource:678",
      "folder": "course-resource-678",
      "location": "course_resource",          // "course_resource" | "module_item"
      "title": "note05",
      "fileName": "note05.pdf",
      "moduleName": null,                      // 모듈 자료면 "10주차" 같은 값
      "position": 5,
      "modulePosition": null,
      "published": true,
      "status": "cached",                      // 아래 상태 표
      "pageCount": 42,                         // 받기 전이면 null
      "visualPageCount": 9,                    // kind가 visual 또는 empty인 페이지 수
      "downloadedAt": "2026-11-29T13:59:00+09:00"
    }
  ]
}
```

| status | 뜻 |
|---|---|
| `not_downloaded` | 목록에만 있고 아직 받지 않음 |
| `cached` | 받아서 `source.pdf`, `pages.json`이 있음 |
| `stale` | 갱신 확인 결과 LMS 쪽이 바뀐 것으로 판단됨 (기존 캐시는 그대로 사용 가능) |
| `error` | 받기 실패. 마지막 오류 사유는 `meta.json`에 기록 |
| `missing` | 예전엔 있었지만 최근 목록에서 사라짐 (교수님이 내린 자료). 캐시는 지우지 않음 |

## pages.json

페이지별 텍스트입니다. 도구는 페이지 범위나 검색 결과 단위로 여기서 꺼내 줍니다.

```jsonc
{
  "schemaVersion": 1,
  "resourceLocator": "course-resource:678",
  "pageCount": 42,
  "extractor": { "tool": "pdftotext", "layout": false },
  "pages": [
    { "page": 1, "chars": 812, "kind": "text",   "text": "…" },
    { "page": 2, "chars": 37,  "kind": "visual", "text": "Sale  SalesLineItem  1  1..*" },
    { "page": 3, "chars": 0,   "kind": "empty",  "text": "" }
  ]
}
```

- 페이지 구분은 `pdftotext` 출력의 `\f` 문자로 합니다. 나눈 개수가 `pdfinfo`의 페이지 수와 다르면 `pdftotext -f N -l N`으로 페이지마다 다시 뽑습니다.
- `chars`는 공백을 뺀 글자 수입니다.
- `kind` 판정 (기준값은 실제 자료를 보고 조정):

| kind | 조건 | 도구 동작 |
|---|---|---|
| `text` | `chars >= 80` | 텍스트로 충분 |
| `visual` | `0 < chars < 80` | 그림 위주일 가능성 → 텍스트와 함께 "이미지로 보기 권장" 표시 |
| `empty` | `chars == 0` | 스캔본이거나 그림만 있음 → 이미지로만 볼 수 있음 |

## meta.json

자료 하나에 대한 상세 정보입니다. ① 우리가 정한 필드는 도구 코드가 읽고, ② `canvasRaw`는 참고·감사용으로만 보관합니다. 코드가 `canvasRaw`에 의존하면 안 됩니다.

```jsonc
{
  "schemaVersion": 1,

  // ① 우리가 정한 필드
  "resourceLocator": "course-resource:678",
  "courseId": "12345",
  "location": "course_resource",
  "resourceId": "678",
  "moduleId": null,
  "moduleItemId": null,
  "title": "note05",
  "fileName": "note05.pdf",
  "pageCount": 42,
  "pdfBytes": 3812345,
  "sha256": "…",
  "downloadedAt": "2026-11-29T13:59:00+09:00",
  "lastCheckedAt": "2026-11-29T13:59:00+09:00",
  "lastError": null,                      // { "at": "…", "reason": "…" }
  "freshness": {
    "method": null,                       // 감사 후 결정: "listing_field" | "http_headers" | "ttl"
    "value": null                         // 비교에 쓸 값 (수정 시각, ETag 등)
  },

  // ② 원본 보관 (참고용)
  "canvasRaw": {
    "listing": { },                       // resources_db 또는 모듈 아이템 응답 중 이 자료 항목 하나
    "pdfHeaders": { }                     // last-modified, etag, content-length, content-type만
  }
}
```

`canvasRaw` 저장 규칙:

- 이 자료 항목 하나만 저장합니다. 과목 전체 응답이나 사용자 정보 응답은 넣지 않습니다.
- 저장 전에 키 이름에 `user`, `email`, `login`, `name`이 들어간 필드는 제거합니다. 단, `file_name`과 `title`은 남깁니다.
- 응답 헤더는 위 네 개만 남기고, 쿠키·인증 관련 헤더는 저장하지 않습니다.

## 페이지 이미지

- `source.pdf`에서 `pdftocairo`로 요청한 페이지만 그립니다. 브라우저가 필요 없습니다.
- 기본 144 DPI. Claude는 긴 변이 약 1568px을 넘는 이미지를 줄여서 보므로, Claude용으로는 144 DPI면 충분합니다. 192 DPI는 사람이 뷰어로 확대해서 볼 때만 씁니다.
- v1은 디스크에 PNG를 저장하지 않고 요청 때마다 렌더링합니다. 느리다고 판단되면 그때 `images/` 캐시를 추가합니다.

## 검색 (v1)

- 요청한 과목들의 `pages.json`을 읽어 페이지 텍스트에서 부분 문자열을 찾습니다. 대소문자 무시, NFC 정규화 후 비교.
- 결과: `[{ resourceLocator, title, page, kind, snippet }]`. 스니펫은 일치 위치 앞뒤 약 80자.
- 부분 문자열 검색이라 "aggregation은"처럼 조사가 붙어도 찾습니다.
- 한 학기 텍스트는 수 MB 수준이라 DB 없이도 충분히 빠릅니다. 느려지거나 관련도 순 정렬이 필요해지면 SQLite FTS5(trigram)로 옮깁니다.

## 캐시 갱신 (미결)

판단 기준은 HY-ON에서 다음을 감사한 뒤 정합니다. 값은 출력하지 않고 필드 이름과 헤더 유무만 확인합니다.

1. `resources_db` 항목에 수정 시각·크기 같은 필드가 있는가 → 있으면 `listing_field`
2. PDF 응답에 `Last-Modified`나 `ETag`가 있는가 → 있으면 `http_headers`
3. 둘 다 없으면 → `ttl` (기본 7일) + 수동 "다시 받기"

그 전까지 갱신 판단은 `checkFreshness(meta, listingItem)` 함수 하나로 감싸 두고, 항상 "최신"을 반환합니다. 기준이 정해지면 이 함수만 바꿉니다.

## 향후 개선 옵션

v1에서는 넣지 않고, 필요해지면 검토할 항목입니다. 모두 저장 구조를 바꾸지 않고 추가할 수 있습니다.

| 옵션 | 내용 | 검토 시점 |
|---|---|---|
| 뷰어 이전/다음 버튼 | MCP App 뷰어 안에서 도구를 직접 호출해 페이지를 넘김. 지금은 학습을 프롬프트 단위로 진행하므로 매 호출 한 페이지로 충분 | 대화 없이 연속으로 넘겨 보고 싶어질 때 |
| PDF 열기 도구 | `source.pdf`를 OS 기본 PDF 뷰어로 열기. 필기·전체 훑어보기용 | 원문 전체를 자주 넘겨 보게 될 때 |
| OCR | 이미지 속 글자·스캔본을 텍스트로 추출. 학습 중에는 Claude가 페이지 이미지를 직접 읽으므로 불필요하고, 필요한 건 검색에 걸리게 할 때뿐 | 스캔본이나 그림 속 글자가 많은 과목이 생길 때 |
| 페이지 이미지 디스크 캐시 | 렌더링한 PNG를 `images/`에 저장 | 요청마다 렌더링하는 속도가 느리게 느껴질 때 |
| SQLite FTS5 검색 | 부분 문자열 검색을 trigram 색인으로 교체, 관련도 순 정렬 | 검색이 느려지거나 결과가 너무 많아질 때 |
| `kind` 판정 기준 조정 | `visual` 기준값(80자)을 실제 자료로 조정 | 실제 HY-ON 자료를 몇 과목 받아 본 뒤 |
