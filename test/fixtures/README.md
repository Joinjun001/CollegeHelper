# 테스트 픽스처

`slides-3p.pdf`는 강의 슬라이드를 흉내 낸 3쪽짜리 PDF입니다. 실제 LMS 자료는 들어 있지 않습니다.

| 쪽 | 내용 | 기대하는 kind |
|---|---|---|
| 1 | 한글·영문 본문 | `text` |
| 2 | 다이어그램 + 짧은 라벨 (`Sale`, `1..*`, `SalesLineItem`) | `visual` |
| 3 | 회색 사각형만 있음 (스캔본처럼 텍스트 없음) | `empty` |

다시 만들 때는 같은 폴더의 `slides-3p.html`을 Chrome으로 인쇄합니다.

```bash
google-chrome --headless --no-sandbox --no-pdf-header-footer \
  --print-to-pdf=test/fixtures/slides-3p.pdf test/fixtures/slides-3p.html
```
