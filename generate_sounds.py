import asyncio
import os
import edge_tts

# Tiefe, britisch-englische Männerstimme
VOICE = "en-GB-RyanNeural"
RATE = "-12%"   # etwas ruhiger & deutlicher
PITCH = "-14Hz" # tiefer, mehr Arena-Feeling

OUTPUT_DIR = "sounds"
os.makedirs(OUTPUT_DIR, exist_ok=True)

# Sonder-Calls für FlightClub Pro
SPECIAL_CALLS = {
    "game_on": "Game on!",
    "game_shot_leg": "Game shot, and the leg!",
    "game_shot_set": "Game shot, and the set!",
    "game_shot_match": "Game shot, and the match!",
    "no_score": "No score!",
    "you_require": "You require",
}

def score_to_text(n: int) -> str:
    if n == 180:
        return "One hundred and eighty!"
    if n == 171:
        return "One hundred and seventy-one!"
    if n == 140:
        return "One hundred and forty!"
    if n == 121:
        return "One hundred and twenty-one!"
    if n == 100:
        return "One hundred!"
    if n == 0:
        return "No score."
    return f"{n}!"

async def create_mp3(text: str, filename: str):
    path = os.path.join(OUTPUT_DIR, filename)
    if os.path.exists(path):
        return  # Bereits vorhandene Dateien überspringen
    communicate = edge_tts.Communicate(text, VOICE, rate=RATE, pitch=PITCH)
    await communicate.save(path)

async def main():
    print("Erzeuge Sonder-Calls...")
    for key, text in SPECIAL_CALLS.items():
        await create_mp3(text, f"{key}.mp3")
        print(f"  ✓ {key}.mp3")

    print("Erzeuge Scores 0 bis 180...")
    for score in range(0, 181):
        text = score_to_text(score)
        await create_mp3(text, f"{score}.mp3")
        if score % 20 == 0:
            print(f"  ✓ bis {score}.mp3 erstellt...")

    print("\nFertig! Alle MP3-Dateien liegen jetzt im Ordner 'sounds/'.")

if __name__ == "__main__":
    asyncio.run(main())