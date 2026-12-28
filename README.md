# Satin

A film-look camera for iPhone that runs in Safari and installs to the Home Screen. No Mac, Xcode or App Store.

## Put it online from your iPhone

1. Save `satin.zip` to Files and tap it once to unzip it.
2. In Safari, open https://github.com/new. Name the repository `satin`, choose Public, turn on "Add a README file" and create it.
3. Open `https://github.com/YOUR-NAME/satin/upload/main`, tap "choose your files", go into the unzipped folder, select every file, then commit.
   If the upload button is missing, use the Safari page menu and pick Request Desktop Website.
4. Open `https://github.com/YOUR-NAME/satin/settings/pages`. Under Branch pick `main` and `/ (root)`, then Save.
5. After a minute or two, open `https://YOUR-NAME.github.io/satin/` in Safari.
6. Tap Share, then Add to Home Screen. Open Satin from the Home Screen and allow the camera.

To update later, upload the new files over the old ones, then open the app twice. The first launch fetches the update and the second one runs it.

## What works in Safari, and what does not

| Works | Not possible in any web app on iPhone |
| --- | --- |
| Choosing the 13 mm, 26 mm (24 mm on Pro), telephoto or front lens | Setting ISO |
| Locking white balance, then setting Kelvin and tint | A chosen fast shutter speed, or the 180 degree shutter rule |
| Real shutter speeds of 1/15 to 30 seconds, by adding frames together | Manual focus |
| Live 3D LUTs, `.cube` import, two online LUT libraries | RAW (DNG), ProRAW, Apple Log and ProRes |
| JPEG, PNG and 16-bit TIFF photos, 1080p and 4K video | Lock Screen, Control Center and Camera Control launch |
| Focus peaking, zebra, false color, histogram, waveform, 4x magnify, grid, level | Volume button shutter |

Exposure brightens or darkens the picture after the phone meters it.
A 16-bit TIFF holds the full result of the processing here, but it starts from 8-bit video frames, so it is not a RAW file.

## Files

`index.html` is the page, `app.js` the controls, `engine.js` the image processing, `looks.js` the LUTs, `files.js` storage and file writing, `sw.js` offline use.
Nothing is uploaded: there is no server and no tracking. `THIRD-PARTY.txt` has the credits.
