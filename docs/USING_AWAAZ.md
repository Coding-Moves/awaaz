# Using Awaaz

Awaaz is a free read-aloud app for text, notes, articles, and supported ebooks. It is designed for people who prefer listening, including readers using read-aloud support for accessibility. It does not require an account.

Try the public app at [awaaz.codingmoves.com](https://awaaz.codingmoves.com/) or read the [source code](https://github.com/Coding-Moves/awaaz).

## First use

1. Paste text into the reader, or choose **Upload a book** to open a supported file.
2. Choose **Natural (AI)** for on-device Kokoro speech, or **Browser** for your device's built-in speech voice. If the deployment has enabled **Cloud**, it avoids the local model download and inference, but sends the current sentence to Google Cloud when you press Play. Cloud response time depends on your network and the provider.
3. Select a voice and speed, then press play. The current sentence is highlighted; use the previous and next controls, or select a sentence, to change position.
4. Return later on the same browser and device to continue from the saved position. Use **Remove** in the continue-listening area to remove a saved item.

Keyboard shortcuts are available while reading: <kbd>Space</kbd> plays or pauses, and the left and right arrow keys move between sentences. The shortcuts do not run while you are typing in a field.

## Files Awaaz can read

| Input | Support | Notes |
| --- | --- | --- |
| Pasted text | Yes | Useful for notes, articles, and short passages. |
| PDF | Text-based PDFs | Scanned/image-only PDFs do not contain extractable text. |
| EPUB | Yes | Awaaz extracts readable chapter text from standard EPUB files. |
| TXT and Markdown | Yes | Read as plain text. |

There is no published file-size limit. Very large books depend on the memory available in your browser and device, so start with a smaller file if extraction or playback is slow.

## Voices and browser support

The Natural engine uses the open-source Kokoro model in a Web Worker. Browsers with compatible WebGPU can use it when available; Awaaz falls back to WebAssembly where supported. The first Natural-voice use downloads roughly 90 MB of model data, which the browser caches for later visits.

The Browser engine uses the Web Speech API. It is the fastest fallback when the Natural model is unavailable, and it may offer voices or languages that Kokoro does not. Voice availability varies by browser, operating system, and installed voices. Some browser voices may use an online service controlled by that browser or operating-system provider.

A modern desktop or mobile browser with JavaScript is required. If the Natural voice cannot load, switch to **Browser** in the reader settings and try a listed device voice.

## Privacy and local data

Awaaz has no account system, advertising, or analytics service. Natural speech and file extraction run in the browser. Recent texts and reading positions are saved in IndexedDB on the device; voice and speed preferences are saved in local storage. Deployments may enable the optional Cloud voice, which sends each sentence to Google Cloud through the Coding Moves speech service when selected and played. The service does not log or store sentence text.

The Natural model and runtime are downloaded from their public delivery services on first use. Those services can receive normal network information such as your IP address for that download, but Awaaz does not upload the text or files you read to them. If you choose Cloud, Google processes text to synthesize speech; use Natural if you want text to stay on your device. To remove saved Awaaz content, remove an item from the app's continue-listening list or clear the site's browser storage.

Read the public [privacy policy](https://awaaz.codingmoves.com/privacy/) for the current implementation details.

## Troubleshooting

| Problem | What to try |
| --- | --- |
| A PDF has no readable text | Confirm it is text-based rather than a scanned image PDF. |
| An EPUB cannot open | Check that it is a standard EPUB file and download a fresh copy if the package is damaged. |
| Natural voice is still downloading or fails | Wait for the first model download to finish, then use the Browser engine if your device cannot run the Natural engine. |
| Cloud voice is unavailable or reaches its allowance | Switch to Natural or Browser, or try Cloud voice after its shared monthly allowance resets. |
| A preferred voice is not listed | Choose another available voice or install/configure a compatible system voice. |
| A saved book is no longer needed | Remove it from the continue-listening list, or clear Awaaz site data in browser settings. |

If you find a reproducible problem, open a [bug report](https://github.com/Coding-Moves/awaaz/issues/new?template=bug_report.yml) without including private text or books.

## Contributing and honest discovery

Awaaz is MIT-licensed. Read the [contribution guide](../CONTRIBUTING.md) before opening a pull request, especially for voice, accessibility, and privacy-related changes.

The project should be shared where it is directly useful—for example, in read-aloud accessibility, browser privacy, or ebook-reading discussions—while clearly disclosing that it is a Coding Moves project and following each community's rules. Do not use mass messages, purchased traffic, fake reviews, or engagement exchanges.

Before a public outreach effort, record a baseline of repository stars, forks, issues, pull requests, releases, and any privacy-reviewed site metrics that already exist. Revisit the same measures after 7 and 30 days, with the goal of learning whether people can successfully try the app and contribute useful feedback—not manufacturing vanity metrics.
