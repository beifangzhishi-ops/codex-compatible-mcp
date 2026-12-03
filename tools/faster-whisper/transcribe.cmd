@echo off
setlocal
"C:\Users\Songjx\AppData\Local\Programs\Python\Python39\python.exe" -X utf8 -u "%~dp0transcribe.py" %*
exit /b %ERRORLEVEL%
