// Separate test-only entry point (iPhone simulator, Android phone). Never imported in the shipping client.
import React from 'react';
import { AppRegistry, Platform, Text } from 'react-native';
import FS from 'react-native-fs';
import { openPhone } from '../runtime';
import { readPad, savePad } from '@suite/workspace';

// Android: the app's external files folder, which adb can write without run-as.
const dir = Platform.OS === 'android' ? FS.ExternalDirectoryPath : FS.DocumentDirectoryPath;
const reply = 'From Mac and ' + (Platform.OS === 'android' ? 'Android' : 'iPhone');
const note = (s) => FS.writeFile(dir + '/stage', s, 'utf8');
let stage = 'startup';
async function check() {
  const config = JSON.parse(await FS.readFile(dir + '/pair.json', 'utf8'));
  await FS.unlink(dir + '/pair.json');
  const { workspace: w } = await openPhone(config.profile);
  stage = 'discovery';
  await note(stage);
  async function until(test) {
    for (let i = 0; i < 140; i++) {
      if (await test()) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw Error('Timed out');
  }
  await until(() => w.snapshot().nearby.includes(config.peer));
  stage = 'join';
  await note(stage);
  await w.join(config.code);
  await until(() => !!w.snapshot().space);
  const space = w.snapshot().space;
  stage = 'receive';
  await note(stage);
  await until(async () => (await readPad(w.data, space)) === 'From Mac');
  stage = 'send';
  await note(stage);
  await savePad(w.data, space, 'From Mac', reply);
  await note('saved');
}
function Test() {
  const [status, setStatus] = React.useState('Testing local sync…');
  React.useEffect(() => {
    check()
      .then(() => setStatus('Sent the reply'))
      .catch(() => {
        void note('failed ' + stage);
        setStatus('Failed during ' + stage);
      });
  }, []);
  return <Text style={{ marginTop: 110, padding: 32 }}>{status}</Text>;
}
AppRegistry.registerComponent('OfflineSuite', () => Test);
