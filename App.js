import React, { useState, useRef, useEffect } from 'react';
import {
  StyleSheet, Text, View, TouchableOpacity, TextInput,
  SafeAreaView, Alert, ActivityIndicator, ScrollView, Platform
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as Speech from 'expo-speech';
import { WebView } from 'react-native-webview';

const PDF_EXTRACTOR_HTML = `
<!DOCTYPE html>
<html>
<head>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
</head>
<body>
<script>
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  async function extractText(base64Data) {
    try {
      const binary = atob(base64Data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
      let fullText = '';
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        fullText += content.items.map(item => item.str).join(' ') + '\\n\\n';
      }
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'SUCCESS', text: fullText.trim() }));
    } catch (err) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ERROR', message: err.message }));
    }
  }
</script>
</body>
</html>
`;

export default function App() {
  const [fileName, setFileName] = useState('No PDF selected');
  const [extractedText, setExtractedText] = useState('');
  const [isExtracting, setIsExtracting] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [speed, setSpeed] = useState(1.0);
  const [availableVoices, setAvailableVoices] = useState([]);
  const [selectedVoiceURI, setSelectedVoiceURI] = useState('');

  const webViewRef = useRef(null);
  const stopFlagRef = useRef(false);

  const loadVoices = async () => {
    if (Platform.OS === 'web' && 'speechSynthesis' in window) {
      const voices = window.speechSynthesis.getVoices();
      if (!voices.length) return;

      const azTrVoices = voices.filter(
        v => v.lang.toLowerCase().includes('az') || v.lang.toLowerCase().includes('tr')
      );
      const listToShow = azTrVoices.length > 0 ? azTrVoices : voices.slice(0, 8);

      setAvailableVoices(
        listToShow.map(v => ({
          id: v.voiceURI,
          name: v.name,
          lang: v.lang,
        }))
      );

      // Forcefully prioritize Babek (Azerbaijani Male) over Banu (Female)
      const best =
        voices.find(v => v.lang.toLowerCase().includes('az') && v.name.toLowerCase().includes('babek')) ||
        voices.find(v => v.name.toLowerCase().includes('babek')) ||
        voices.find(v => v.lang.toLowerCase().includes('az') && !v.name.toLowerCase().includes('banu')) ||
        voices.find(v => v.lang.toLowerCase().includes('tr') && (v.name.toLowerCase().includes('ahmet') || v.name.toLowerCase().includes('cem'))) ||
        voices.find(v => v.lang.toLowerCase().includes('tr'));

      if (best && !selectedVoiceURI) {
        setSelectedVoiceURI(best.voiceURI);
      }
    } else {
      const voices = await Speech.getAvailableVoicesAsync();
      const azTrVoices = voices.filter(
        v => v.language.toLowerCase().startsWith('az') || v.language.toLowerCase().startsWith('tr')
      );
      const listToShow = azTrVoices.length > 0 ? azTrVoices : voices.slice(0, 8);

      setAvailableVoices(
        listToShow.map(v => ({
          id: v.identifier,
          name: v.name,
          lang: v.language,
        }))
      );

      const best =
        voices.find(v => v.language.toLowerCase().startsWith('az')) ||
        voices.find(v => v.language.toLowerCase().startsWith('tr') && (v.name.toLowerCase().includes('cem') || v.name.toLowerCase().includes('ahmet'))) ||
        voices.find(v => v.language.toLowerCase().startsWith('tr'));

      if (best && !selectedVoiceURI) {
        setSelectedVoiceURI(best.identifier);
      }
    }
  };

  useEffect(() => {
    loadVoices();
    if (Platform.OS === 'web' && 'speechSynthesis' in window) {
      window.speechSynthesis.onvoiceschanged = loadVoices;
      const timer = setTimeout(loadVoices, 1000);
      return () => clearTimeout(timer);
    }
  }, []);

  const pickPDF = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: 'application/pdf',
        copyToCacheDirectory: true,
      });

      if (result.canceled) return;
      const file = result.assets[0];
      setFileName(file.name);
      setIsExtracting(true);
      setExtractedText('');

      if (Platform.OS === 'web') {
        if (!window.pdfjsLib) {
          await new Promise((resolve) => {
            const script = document.createElement('script');
            script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
            script.onload = resolve;
            document.head.appendChild(script);
          });
          window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        }
        const response = await fetch(file.uri);
        const arrayBuffer = await response.arrayBuffer();
        const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        let fullText = '';
        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i);
          const content = await page.getTextContent();
          fullText += content.items.map((item) => item.str).join(' ') + '\n\n';
        }
        setExtractedText(fullText.trim());
        setIsExtracting(false);
      } else {
        const base64 = await FileSystem.readAsStringAsync(file.uri, {
          encoding: FileSystem.EncodingType.Base64,
        });
        webViewRef.current?.injectJavaScript(`extractText("${base64}"); true;`);
      }
    } catch (err) {
      setIsExtracting(false);
      Alert.alert('Error', 'Failed to read file: ' + err.message);
    }
  };

  const handleWebViewMessage = (event) => {
    setIsExtracting(false);
    const data = JSON.parse(event.nativeEvent.data);
    if (data.type === 'SUCCESS') {
      setExtractedText(data.text);
    } else {
      Alert.alert('PDF Error', data.message);
    }
  };

  const toggleSpeech = async () => {
    if (isSpeaking) {
      stopFlagRef.current = true;
      if (Platform.OS === 'web') {
        window.speechSynthesis.cancel();
      } else {
        Speech.stop();
      }
      setIsSpeaking(false);
      return;
    }

    const cleanText = extractedText.trim();
    if (!cleanText) return;

    stopFlagRef.current = false;

    if (Platform.OS === 'web') {
      if (!('speechSynthesis' in window)) {
        alert('Text-to-speech not supported in this browser.');
        return;
      }

      window.speechSynthesis.cancel();
      setIsSpeaking(true);

      const voices = window.speechSynthesis.getVoices();
      const chosenVoice = voices.find(v => v.voiceURI === selectedVoiceURI);

      const isTurkishVoice = chosenVoice && chosenVoice.lang.toLowerCase().startsWith('tr');
      const textToRead = isTurkishVoice
        ? cleanText.replace(/ə/g, 'e').replace(/Ə/g, 'E')
        : cleanText;

      const chunks = textToRead.match(/[^.!?]+[.!?]+|[^.!?]+/g) || [textToRead];

      for (let i = 0; i < chunks.length; i++) {
        if (stopFlagRef.current) break;
        const part = chunks[i].trim();
        if (!part) continue;

        await new Promise((resolve) => {
          const utterance = new SpeechSynthesisUtterance(part);
          if (chosenVoice) {
            utterance.voice = chosenVoice;
            utterance.lang = chosenVoice.lang;
          } else {
            utterance.lang = 'az-AZ';
          }
          utterance.rate = speed;

          utterance.onend = () => resolve();
          utterance.onerror = () => resolve();

          window.currentUtterance = utterance;
          window.speechSynthesis.speak(utterance);
        });
      }

      setIsSpeaking(false);
    } else {
      setIsSpeaking(true);
      const chosenVoice = availableVoices.find(v => v.id === selectedVoiceURI);
      const isTurkishVoice = chosenVoice && chosenVoice.lang.toLowerCase().startsWith('tr');
      const textToRead = isTurkishVoice
        ? cleanText.replace(/ə/g, 'e').replace(/Ə/g, 'E')
        : cleanText;

      Speech.speak(textToRead, {
        voice: chosenVoice ? chosenVoice.id : undefined,
        language: chosenVoice ? chosenVoice.lang : 'az-AZ',
        rate: speed,
        onDone: () => setIsSpeaking(false),
        onStopped: () => setIsSpeaking(false),
        onError: () => setIsSpeaking(false),
      });
    }
  };

  const changeSpeed = (delta) => {
    setSpeed((prev) => Math.min(1.5, Math.max(0.7, Number((prev + delta).toFixed(1)))));
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <Text style={styles.title}>Presentation Reader</Text>
        <Text style={styles.subtitle}>Pick your presentation PDF to listen aloud</Text>

        {/* PDF Picker Card */}
        <View style={styles.card}>
          <Text style={styles.fileName} numberOfLines={1}>{fileName}</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={pickPDF} disabled={isExtracting}>
            {isExtracting ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.btnText}>Select PDF File</Text>
            )}
          </TouchableOpacity>
        </View>

        {/* Voice Selector Card */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>Select Voice ({availableVoices.length} found)</Text>
            <TouchableOpacity onPress={loadVoices}>
              <Text style={styles.refreshLink}>↻ Refresh</Text>
            </TouchableOpacity>
          </View>

          {availableVoices.length === 0 ? (
            <Text style={styles.hintText}>
              No AZ/TR voices detected yet. Ensure you are online in Edge and tap Refresh.
            </Text>
          ) : (
            <View style={{ gap: 8 }}>
              {availableVoices.map((v) => {
                const isSelected = v.id === selectedVoiceURI;
                return (
                  <TouchableOpacity
                    key={v.id}
                    style={[styles.voiceOption, isSelected && styles.voiceOptionActive]}
                    onPress={() => setSelectedVoiceURI(v.id)}
                  >
                    <Text style={styles.voiceOptionText}>
                      {isSelected ? '● ' : '○ '}
                      {v.name} ({v.lang})
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          )}
        </View>

        {/* Speed Card */}
        <View style={styles.card}>
          <Text style={styles.label}>Reading Speed: {speed.toFixed(1)}x</Text>
          <View style={styles.row}>
            <TouchableOpacity style={styles.smallBtn} onPress={() => changeSpeed(-0.1)}>
              <Text style={styles.btnText}>- Slower</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.smallBtn} onPress={() => setSpeed(1.0)}>
              <Text style={styles.btnText}>1.0x</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.smallBtn} onPress={() => changeSpeed(0.1)}>
              <Text style={styles.btnText}>+ Faster</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Play / Stop Button */}
        <TouchableOpacity
          style={[
            styles.playBtn,
            isSpeaking && styles.stopBtn,
            !extractedText.trim() && styles.disabledBtn,
          ]}
          onPress={toggleSpeech}
          disabled={!extractedText.trim()}
        >
          <Text style={styles.playBtnText}>
            {isSpeaking ? '■ Stop Reading' : '▶ Read Aloud'}
          </Text>
        </TouchableOpacity>

        {/* Extracted Text Box */}
        <View style={styles.card}>
          <Text style={styles.label}>Extracted Text (Editable)</Text>
          <TextInput
            style={styles.textArea}
            multiline
            value={extractedText}
            onChangeText={setExtractedText}
            placeholder="Your presentation text will appear here..."
            placeholderTextColor="#666"
          />
        </View>
      </ScrollView>

      {/* Hidden PDF.js Worker for iOS */}
      {Platform.OS !== 'web' && (
        <View style={{ height: 0, width: 0, overflow: 'hidden' }}>
          <WebView
            ref={webViewRef}
            originWhitelist={['*']}
            source={{ html: PDF_EXTRACTOR_HTML }}
            onMessage={handleWebViewMessage}
          />
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#111' },
  scroll: { padding: 20, gap: 16 },
  title: { fontSize: 28, fontWeight: 'bold', color: '#fff' },
  subtitle: { fontSize: 15, color: '#aaa', marginBottom: 8 },
  card: { backgroundColor: '#1c1c1e', borderRadius: 16, padding: 16, gap: 12 },
  fileName: { color: '#ccc', fontSize: 15, fontWeight: '600', textAlign: 'center' },
  label: { color: '#ccc', fontSize: 14, fontWeight: '600' },
  row: { flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  refreshLink: { color: '#0a84ff', fontSize: 14, fontWeight: '600' },
  hintText: { color: '#aaa', fontSize: 13, lineHeight: 18 },
  voiceOption: { backgroundColor: '#2c2c2e', padding: 12, borderRadius: 10 },
  voiceOptionActive: { backgroundColor: '#0a84ff' },
  voiceOptionText: { color: '#fff', fontSize: 14, fontWeight: '500' },
  primaryBtn: { backgroundColor: '#0a84ff', padding: 15, borderRadius: 12, alignItems: 'center' },
  smallBtn: { flex: 1, backgroundColor: '#2c2c2e', padding: 12, borderRadius: 10, alignItems: 'center' },
  playBtn: { backgroundColor: '#30d158', padding: 18, borderRadius: 14, alignItems: 'center' },
  stopBtn: { backgroundColor: '#ff453a' },
  disabledBtn: { opacity: 0.35 },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  playBtnText: { color: '#fff', fontSize: 19, fontWeight: 'bold' },
  textArea: {
    backgroundColor: '#2c2c2e', color: '#fff', borderRadius: 10,
    padding: 12, height: 200, textAlignVertical: 'top', fontSize: 15
  }
});