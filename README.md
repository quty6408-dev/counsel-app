# 상담 관리 (counsel-app)

갤럭시 탭과 PC에 설치해 쓰는 상담 관리 웹앱(PWA)입니다. 내담자 정보, 상담 일지, S펜 메모, 일정, 상담 녹음과 녹취록을 관리하고, 한글(hwp·hwpx) 파일로 정리해 둔 기존 상담 기록을 불러옵니다.

- 설치 주소: https://quty6408-dev.github.io/counsel-app/
- 이 저장소에는 앱 파일만 들어 있습니다. 상담 기록, 녹음, 녹취록은 앱을 실행한 기기의 브라우저 저장소(IndexedDB)에만 저장되고, 이 저장소나 인터넷으로 전송되지 않습니다.
- 인터넷이 끊겨도 앱이 열리도록 `sw.js`가 앱 파일을 기기에 보관합니다.

## 파일 구성

| 파일 | 용도 |
|---|---|
| `index.html` | 앱 본체(화면, 기능, 디자인) |
| `doc-import.js` | 한글(hwp·hwpx), 워드(docx), 텍스트(txt) 파일에서 글자를 꺼내고 회기별로 나눔 |
| `stt-worker.js` | 녹음을 기기 안에서 텍스트로 바꾸는 작업자(Whisper 모델) |
| `vendor/` | 음성 인식 계산 엔진(ONNX Runtime Web). 라이브러리 본체(transformers.js)는 jsDelivr에서 원본 그대로 불러옵니다. 출처와 사용 허가는 `vendor/LICENSES.txt`에 있습니다. |
| `sw.js` | 오프라인 실행과 업데이트 관리 |
| `manifest.webmanifest`, `icons/` | 홈 화면과 바탕 화면 설치 정보 |

음성 인식 모델(whisper-small 약 300MB, whisper-large-v3-turbo 약 600MB)은 처음 변환할 때 Hugging Face에서 한 번 내려받아 기기에 보관합니다. 녹음 자체는 기기 밖으로 나가지 않습니다.

## 파일을 고친 뒤 다시 올릴 때

`index.html`이나 다른 앱 파일을 고쳤다면 `sw.js` 맨 위의 `CACHE` 값(예: `counsel-app-v2.1.0`)도 함께 바꿉니다. 이 값이 바뀌어야 이미 설치된 앱이 새 버전을 알아채고 화면 위쪽에 [지금 업데이트] 버튼을 띄웁니다. `vendor/` 안의 라이브러리를 바꿀 때는 `VENDOR` 값도 바꿉니다.
