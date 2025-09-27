let mediaRecorder;
let audioChunks = [];
let silenceTimer;
let isConversationActive = false;
let currentStream = null; // mic stream reference

// ---------------------- Socket.IO ----------------------
//const socket = io();
//socket.on("bot_response", (data) => {
//    if (data.error) {
//        updateStatus("Error: " + data.error);
//        return;
//    }

//    document.getElementById("transcription").innerText = data.transcription || "";
//    document.getElementById("ai_response").innerText = data.ai_response || "";

//    const audioPlayer = document.getElementById("responseAudio");
//    const audioContainer = document.getElementById("audioContainer");

//    if (data.audio_response_url) {
//        audioPlayer.src = data.audio_response_url + "?t=" + new Date().getTime();
//        audioContainer.classList.remove("hidden");

//        audioPlayer.play().catch(e => console.log("Auto-play prevented:", e));

//        audioPlayer.onended = () => {
//            audioContainer.classList.add("hidden");
//            if (isConversationActive) {
//                startRecording();
//            }
//        };
//    }

//    updateStatus("Done!");
//});

// ---------------------- Helper Functions ----------------------
function getExtensionFromMime(mime) {
    if (!mime) return "webm";
    if (mime.includes("wav")) return "wav";
    if (mime.includes("ogg")) return "ogg";
    if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
    if (mime.includes("webm")) return "webm";
    return "webm";
}

function writeString(view, offset, string) {
    for (let i = 0; i < string.length; i++) {
        view.setUint8(offset + i, string.charCodeAt(i));
    }
}

function interleave(left, right) {
    const length = left.length + right.length;
    const result = new Float32Array(length);
    let index = 0, inputIndex = 0;
    while (index < length) {
        result[index++] = left[inputIndex];
        result[index++] = right[inputIndex];
        inputIndex++;
    }
    return result;
}

function floatTo16BitPCM(output, offset, input) {
    for (let i = 0; i < input.length; i++, offset += 2) {
        let s = Math.max(-1, Math.min(1, input[i]));
        output.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
}

async function convertBlobToWav(blob) {
    const arrayBuffer = await blob.arrayBuffer();
    const audioCtx = new (window.OfflineAudioContext || window.AudioContext)(1, 1, 44100);
    const decoded = await audioCtx.decodeAudioData(arrayBuffer);

    const numChannels = decoded.numberOfChannels;
    const sampleRate = decoded.sampleRate;
    let interleaved;
    if (numChannels === 2) {
        interleaved = interleave(decoded.getChannelData(0), decoded.getChannelData(1));
    } else {
        interleaved = decoded.getChannelData(0);
    }

    const buffer = new ArrayBuffer(44 + interleaved.length * 2);
    const view = new DataView(buffer);

    writeString(view, 0, "RIFF");
    view.setUint32(4, 36 + interleaved.length * 2, true);
    writeString(view, 8, "WAVE");
    writeString(view, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numChannels * 2, true);
    view.setUint16(32, numChannels * 2, true);
    view.setUint16(34, 16, true);
    writeString(view, 36, "data");
    view.setUint32(40, interleaved.length * 2, true);

    floatTo16BitPCM(view, 44, interleaved);

    return new Blob([view], { type: "audio/wav" });
}

// ---------------------- API Calls ----------------------
async function sendAudioData(audioBlob, filename = "recording.wav") {
    if (!audioBlob || audioBlob.size < 10000) {
        console.warn("Audio too short, skipping send.");
        if (isConversationActive) startRecording();
        return;
    }

    try {
        const formData = new FormData();
        formData.append("audio", audioBlob, filename);

        console.log("Sending audio to /api/voice/chat —", filename, audioBlob.type);
        const res = await fetch("/api/voice/chat", { method: "POST", body: formData });
        console.log("Response status:", res.status);

        if (!res.ok) {
            const errorText = await res.text();
            console.error("API Error:", errorText);
            updateStatus(`API Error: ${res.status}`);
            return;
        }

        const data = await res.json();
        console.log("API Response:", data);

        document.getElementById("transcription").innerText = data.transcription || "";
        document.getElementById("ai_response").innerText = data.aiResponse || "";

        const audioPlayer = document.getElementById("responseAudio");
        const audioContainer = document.getElementById("audioContainer");

        if (data.audioResponseUrl) {
            audioPlayer.src = data.audioResponseUrl + "?t=" + new Date().getTime();
            audioContainer.classList.remove("hidden");

            audioPlayer.play().catch(e => console.log("Auto-play prevented:", e));

            audioPlayer.onended = () => {
                audioContainer.classList.add("hidden");
                if (isConversationActive) {
                    setTimeout(() => startRecording(), 1000);
                }
            };
        }

        updateStatus("Response ready!");
    } catch (error) {
        console.error("Error sending audio:", error);
        updateStatus("Error processing audio: " + error.message);
    }
}

// ---------------------- UI Controls ----------------------
const micButton = document.getElementById("micButton");
micButton.onclick = () => {
    if (!isConversationActive) {
        startConversation();
        micButton.classList.remove("idle");
        micButton.classList.add("active");
    } else {
        stopConversation();
        micButton.classList.remove("active");
        micButton.classList.add("idle");
    }
};

function updateStatus(message) {
    const statusEl = document.getElementById("status");
    statusEl.innerText = message;

    if (message === "call disconnected!") {
        statusEl.style.color = "red";
        setTimeout(() => {
            if (statusEl.innerText === "call disconnected!") {
                statusEl.innerText = "";
                statusEl.style.color = "white";
            }
        }, 4000);
    } else {
        statusEl.style.color = "white";
    }
}

// ---------------------- Conversation Controls ----------------------
function startConversation() {
    if (isConversationActive) return;
    isConversationActive = true;
    startRecording();
    updateStatus("Connected! Casey is listening...");
}

function stopConversation() {
    isConversationActive = false;

    if (mediaRecorder && mediaRecorder.state !== "inactive") {
        mediaRecorder.stop();
    }

    if (currentStream) {
        currentStream.getTracks().forEach(track => track.stop());
        currentStream = null;
    }

    clearTimeout(silenceTimer);

    const audioPlayer = document.getElementById("responseAudio");
    const audioContainer = document.getElementById("audioContainer");

    if (!audioPlayer.paused) {
        audioPlayer.pause();
        audioPlayer.currentTime = 0;
    }

    audioContainer.classList.add("hidden");
    document.getElementById("transcription").innerText = "";
    document.getElementById("ai_response").innerText = "";

    updateStatus("call disconnected!");
}

// ---------------------- Recording & Silence Detection ----------------------
function startRecording() {
    if (!isConversationActive) return;

    navigator.mediaDevices.getUserMedia({
        audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
        }
    })
        .then(stream => {
            currentStream = stream;

            let options = { mimeType: "audio/webm;codecs=opus" };
            if (!MediaRecorder.isTypeSupported(options.mimeType)) {
                options = { mimeType: "audio/webm" };
            }
            if (!MediaRecorder.isTypeSupported(options.mimeType)) {
                options = {};
            }

            mediaRecorder = new MediaRecorder(stream, options);
            audioChunks = [];

            mediaRecorder.ondataavailable = e => {
                //if (e.data.size > 0) {
                //    audioChunks.push(e.data);

                //    // ------------------- STREAMING SOCKET -------------------
                //    e.data.arrayBuffer().then(buffer => {
                //        const bytes = new Uint8Array(buffer);
                //        socket.emit("audio_chunk", bytes); // live stream to server
                //    });
                //}
            };

            mediaRecorder.onstop = async () => {
                if (!isConversationActive || audioChunks.length === 0) return;

                try {
                    const rawBlob = new Blob(audioChunks, {
                        type: audioChunks[0]?.type || "audio/webm"
                    });

                    let wavBlob = await convertBlobToWav(rawBlob);
                    updateStatus("Processing your message...");

                    // ------------------- FULL API CALL -------------------
                    sendAudioData(wavBlob, `recording.wav`);
                } catch (error) {
                    console.error("Error processing audio:", error);
                    updateStatus("Error processing audio");
                    if (isConversationActive) {
                        setTimeout(() => startRecording(), 2000);
                    }
                }
            };

            mediaRecorder.start(100); // stream every 100ms
            resetSilenceTimer();
            updateStatus("Listening... (speak now)");

            // Silence detection
            const audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const source = audioContext.createMediaStreamSource(stream);
            const analyser = audioContext.createAnalyser();
            analyser.fftSize = 256;
            source.connect(analyser);

            const dataArray = new Uint8Array(analyser.frequencyBinCount);

            function checkSilence() {
                if (!isConversationActive) return;

                analyser.getByteFrequencyData(dataArray);
                const volume = dataArray.reduce((a, b) => a + b) / dataArray.length;

                if (volume > 3) {
                    resetSilenceTimer();
                }

                requestAnimationFrame(checkSilence);
            }

            checkSilence();
        })
        .catch(err => {
            console.error("Microphone access error:", err);
            updateStatus("Microphone access denied!");
            alert("Please allow microphone access to use Casey!");
        });
}

function resetSilenceTimer() {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
        if (mediaRecorder && mediaRecorder.state === "recording") {
            updateStatus("Processing...");
            mediaRecorder.stop();
        }
    }, 3000);
}
