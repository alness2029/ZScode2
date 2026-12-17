# Info

The problem this app intends to solve is common common code insecurities prevelant in vibecoded programs. This includes secrets in code, errors, or vunerabilities. 

The target audience for this app is anyone who codes, though this is more so intended for code that dosen't require compilation. 

The current solution to this problem is often AI, which this uses in addition to hardcoded rules to prevent the exposure of secrets. 




## Limits and ethics

- Projects can be up to 400,000 characters.
- Reviews are lost when you close the app, so download the report if you want to keep it.
- The originality check can't search the internet. It only catches copied code that Claude recognises,
  and licence or credit comments.
- The "signs of AI generation" section is a guess. Nothing can detect that reliably.
- An AI subscription is required

As for ethics those who firmly oppose AI may have issue with their code being verifed, nd thus trained on by a model.

# Function

ZScode reviews code you paste or upload and scores it against a fixed rubric. Every problem comes with
a plain-language explanation and a fix. It can write the fixes for you, suggest improvements and answer
questions about the review.




# AI Agknowledgment

```
AI is used in the general execution of this app, as it's nature suggests.
AI made README
IN CODING:

AI was used to make a secure rubric, and part of the Claude Code CLI interfacing. 
AI was was used to double check / optimize parts of the code but was never allowed to freely create anything.


```

## Setup and running

You need a paid Claude plan and Python 3.10 or newer (on Windows, it offers to install Python).

- **Windows:** double-click `start.bat`
- **Mac / Linux:** run `sh start.sh` in this folder

The first time, this installs the Python packages into `.venv`, installs Claude Code if you don't have
it, and signs you in. After that it just starts the app.

To do it by hand, run `pip install -r requirements.txt`, `claude auth login` and `python app.py`.

The app opens in its own window. Without `pywebview` it opens in your browser at http://127.0.0.1:8000
instead, which is always the case on Linux.

"Load sample project" fills in a small app with deliberate security holes, if you want something to try.

## How a review works

1. The automated checks in `app.py` search the code for leaked keys, risky calls, licence notices and
   duplicated blocks.
2. Claude marks every rubric criterion pass, partial, fail or n/a, lists the problems it found, and
   confirms or rejects each hit from step 1. It runs with no tools in an empty folder, so it can read
   your code but not run it.
3. `app.py` turns those marks into a score. One critical problem caps the score at 54, and
   one high problem caps it at 69.

If you upload your own project, you can let Claude run its tests while fixing it. That happens in a
temporary copy, but it isn't a full sandbox, so only do it with code you trust.



## Tests

```
pip install flask pytest
python -m pytest
```

The tests use a fake Claude, so they don't need a login or an internet connection.

## Files

- `app.py`: the whole server: rubric, checks, reviews, fixes and the window. `python app.py chat` chats
  with Claude in the terminal
- `static/`: the web page (`index.html`, `style.css`, `script.js`)
- `test_app.py`: the tests
- `samples/flawed_notes_app/`: the sample project
- `start.bat`, `start.sh`: set up and start the app
