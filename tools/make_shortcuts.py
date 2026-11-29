"""Creates the "Expert-ке жол" dashboard icon and Windows shortcuts (Desktop, Start menu).
The shortcut opens the dashboard as its own app window in Google Chrome (Edge if Chrome is missing).
Run:  python make_shortcuts.py          (create / update)
      python make_shortcuts.py --remove (delete the shortcuts)
"""
import os
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ICON = os.path.join(HERE, "expert.ico")
URL = "https://expert-coach-ivory.vercel.app"  # the web app (the old claude.ai artifact is no longer updated)
NAME = "Expert-ке жол"
CHROME_PATHS = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Google\Chrome\Application\chrome.exe"),
]
EDGE_PATH = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
# Chrome first; Edge only if Chrome is not installed
EDGE = next((p for p in CHROME_PATHS if os.path.exists(p)), EDGE_PATH)
APPDATA = os.environ["APPDATA"]
TARGETS = [
    os.path.join(os.environ["USERPROFILE"], "Desktop"),
    os.path.join(APPDATA, r"Microsoft\Windows\Start Menu\Programs"),
]
# no longer opened at Windows start-up (the user asked to turn that off); --remove still cleans an old one
STARTUP = os.path.join(APPDATA, r"Microsoft\Windows\Start Menu\Programs\Startup")
# the taskbar pin (only updated if the user pinned it; a new pin cannot be created from a script)
PIN = os.path.join(APPDATA, r"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar")
if os.path.exists(os.path.join(PIN, "Expert-ке жол.lnk")):
    TARGETS.append(PIN)


def make_icon():
    size = 256
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([8, 8, size - 8, size - 8], radius=56, fill=(47, 79, 216, 255))
    # rising rating line (newbie grey -> pupil green -> specialist cyan -> expert white)
    pts = [(46, 196), (96, 168), (138, 176), (182, 110), (214, 64)]
    d.line(pts, fill=(255, 255, 255, 255), width=18, joint="curve")
    for x, y in pts[:-1]:
        d.ellipse([x - 12, y - 12, x + 12, y + 12], fill=(255, 255, 255, 255))
    d.ellipse([214 - 20, 64 - 20, 214 + 20, 64 + 20], fill=(255, 214, 10, 255))
    try:
        font = ImageFont.truetype("arialbd.ttf", 54)
        d.text((40, 30), "1600", font=font, fill=(255, 255, 255, 235))
    except Exception:
        pass
    img.save(ICON, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])


def ps_quote(s):
    return "'" + s.replace("'", "''") + "'"


def create():
    make_icon()
    args = f"--app={URL} --window-size=1280,860"
    script = []
    for folder in TARGETS:
        path = os.path.join(folder, NAME + ".lnk")
        script.append(
            "$s = (New-Object -ComObject WScript.Shell).CreateShortcut(" + ps_quote(path) + ");"
            f"$s.TargetPath = {ps_quote(EDGE)}; $s.Arguments = {ps_quote(args)};"
            f"$s.IconLocation = {ps_quote(ICON + ',0')}; $s.Description = {ps_quote('Codeforces Expert дашборды')};"
            f"$s.WorkingDirectory = {ps_quote(os.path.dirname(EDGE))}; $s.Save();"
        )
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", " ".join(script)], check=True)
    for folder in TARGETS:
        print("OK" if os.path.exists(os.path.join(folder, NAME + ".lnk")) else "MISSING", os.path.join(folder, NAME + ".lnk"))


def remove():
    for folder in TARGETS + [STARTUP]:
        p = os.path.join(folder, NAME + ".lnk")
        if os.path.exists(p):
            os.remove(p)
            print("removed", p)


if __name__ == "__main__":
    remove() if "--remove" in sys.argv else create()
