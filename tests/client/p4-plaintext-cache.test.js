import { sweepPlaintextCache } from '../../src/services/attachmentService';

jest.mock('@react-native-async-storage/async-storage', () => ({ getItem: jest.fn(), setItem: jest.fn() }));

const run = (options) => {
  const names = [
    'ImagePicker',
    'ImageManipulator',
    'DocumentPicker',
    'wc-27dd6491.jpg',
    'wc-41c17f73.pdf',
    'wc-0a0b0c0d.enc',
    'http-cache',
  ];
  const deleted = [];
  class Directory {
    // eslint-disable-next-line class-methods-use-this
    list() {
      return names.map((name) => ({ delete: () => deleted.push(name), name }));
    }
  }

  sweepPlaintextCache({ ...options, fileSystem: { Directory, Paths: { cache: 'cache' } } });

  return deleted;
};

describe('plaintext cache sweep', () => {
  it('drops picker copies after a file is prepared but keeps files being viewed', () => {
    expect(run()).toEqual(['ImagePicker', 'ImageManipulator', 'DocumentPicker']);
  });

  it('drops every decrypted file on start and keeps encrypted pending uploads', () => {
    expect(run({ all: true })).toEqual([
      'ImagePicker',
      'ImageManipulator',
      'DocumentPicker',
      'wc-27dd6491.jpg',
      'wc-41c17f73.pdf',
    ]);
  });
});
