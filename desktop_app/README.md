Zenith
The minimalist, unobtrusive, and powerful AI desktop agent.

Zenith is a premium desktop AI assistant built with Python and PySide6. Designed to stay completely out of your way until you need it, Zenith idles as a nearly invisible, borderless line at the absolute top of your screen. When summoned via voice or click, it smoothly drops down into a sleek, Dynamic Island-inspired interface, ready to answer questions, take live dictation, or physically control your PC using Google's Gemini AI.

✨ Key Features
Zero Clutter, Maximum Access (Idle Line): Zenith lives in your system tray and at the top edge of your monitor as a 1-pixel thin line. No bulky windows, no permanent screen real estate taken up.

Strict Wake Word Activation: Powered by a local Picovoice Porcupine engine, Zenith listens completely offline for the strict wake word: "Jarvis". No false triggers, no background noise interference.

The "IT Agent" (PC Control): Using Gemini API Tool Calling, Zenith doesn't just talk—it acts. Ask Zenith to "Open Spotify" or "Go to GitHub," and it will seamlessly launch local .exe applications or open URLs in your default browser.

Modern Dynamic UI: * A sleek, rounded chat input bar inspired by ChatGPT/Gemini.

Smart Action Button: Idles as a Microphone icon for voice capture, but instantly morphs into a Send icon the moment you begin typing.

Live Dictation & Voice Visualizer: Speak naturally. Zenith dictates your words live into the text box and features a real-time, colorful voice visualizer that morphs and reacts to your audio cadence.

🛠️ Tech Stack
Frontend UI: Python, PySide6 (Qt)

AI Engine: Google Gemini 1.5 Pro/Flash (via REST API for lightweight packaging)

Wake Word: Picovoice Porcupine (Local, Offline)

Voice/Dictation: SpeechRecognition / Whisper (Wispr flow)

Packaging: PyInstaller (Compiled to a single .exe)

🚀 Getting Started
1. Prerequisites
Ensure you have Python 3.10+ installed on your Windows/Mac machine. You will also need API keys for the AI and Wake Word engines:

Gemini API Key: Get one from Google AI Studio.

Picovoice Access Key: Get a free tier key from the Picovoice Console.

2. Installation
Clone the repository and install the required dependencies:

Bash
git clone https://github.com/yourusername/zenith.git
cd zenith
pip install -r requirements.txt
3. Environment Variables
Create a .env file in the root directory (or set these in your system environment) to connect the brain and the ears:

Code snippet
GEMINI_API_KEY=your_google_gemini_api_key_here
PICOVOICE_ACCESS_KEY=your_picovoice_key_here
4. Run the App
Launch the assistant natively:

Bash
python desktop_app/main.py
🎮 Usage Guide
Activating Zenith:

Voice: Simply say "Jarvis". The top line will drop down, the visualizer will activate, and it will begin listening to your command.

Click: Click the thin line at the top of your screen to drop the UI down.

Tray Icon: Right-click the Zenith icon in your system tray for Settings or to quit the application.

Interacting:

Type: Click the input bar and start typing. Hit Enter or click the Send icon.

Speak: Click the Microphone icon. Watch your words dictate live into the input box. Stop speaking to process the command.

Command Examples:

"What's the weather like today?" (Standard chat response)

"Open Notepad." (IT Agent will launch the local app)

"Open YouTube." (IT Agent will open your default browser)

📦 Building the Executable
To compile Zenith into a single, standalone .exe file (with no terminal window), run PyInstaller using the provided .spec file. This handles the hidden imports and packages the PySide6 UI and Porcupine wake-word binaries correctly:

Bash
python -m PyInstaller --noconfirm --clean "JarvisAI.spec"
The final executable will be located in the dist/ folder.

📜 License
MIT License. Feel free to fork, modify, and build your own ultimate desktop assistant.
