import PropTypes from 'prop-types';
import React, { useState, useEffect } from 'react';
import { Text, View, Image, StyleSheet } from 'react-native';

import { colors } from '../config/constants';
import { buildInitials } from '../utils/chat';
import { profileApi } from '../api/profileApi';
import { avatarBytesToDataUri } from '../platform/media/avatarImage';

const MAX_CACHE_ENTRIES = 100;
const avatarDataUriCache = new Map();

const setCachedAvatar = (key, value) => {
  if (avatarDataUriCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = avatarDataUriCache.keys().next().value;
    avatarDataUriCache.delete(oldestKey);
  }

  avatarDataUriCache.set(key, value);
};

export const clearAvatarCache = () => {
  avatarDataUriCache.clear();
};

const Avatar = ({
  api = profileApi,
  displayName = '',
  localUri = null,
  refreshKey = 0,
  size = 48,
  style,
  userId = null,
}) => {
  const cacheKey = userId ? `${userId}:${refreshKey}` : null;
  const cachedUri = cacheKey && api === profileApi ? avatarDataUriCache.get(cacheKey) || null : null;
  const [fetchedUri, setFetchedUri] = useState(cachedUri);

  useEffect(() => {
    if (localUri || !userId || !api || typeof api.getUserAvatar !== 'function') {
      setFetchedUri((prev) => (prev === null ? prev : null));
      return undefined;
    }

    if (api === profileApi && avatarDataUriCache.has(cacheKey)) {
      const hit = avatarDataUriCache.get(cacheKey) || null;
      setFetchedUri((prev) => (prev === hit ? prev : hit));
      return undefined;
    }

    let active = true;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;

    api
      .getUserAvatar({ signal: controller ? controller.signal : undefined, userId })
      .then((response) => {
        if (!active) {
          return;
        }

        const nextUri = response && response.data ? avatarBytesToDataUri(response.data) : null;

        if (api === profileApi && cacheKey) {
          setCachedAvatar(cacheKey, nextUri);
        }

        setFetchedUri((prev) => (prev === nextUri ? prev : nextUri));
      })
      .catch(() => {
        if (!active) {
          return;
        }

        setFetchedUri((prev) => (prev === null ? prev : null));
      });

    return () => {
      active = false;

      if (controller) {
        controller.abort();
      }
    };
  }, [api, cacheKey, localUri, userId]);

  const activeUri = localUri || fetchedUri;
  const dimensionStyle = {
    borderRadius: size / 2,
    height: size,
    width: size,
  };
  const label = displayName ? `Ảnh đại diện của ${displayName}` : 'Ảnh đại diện';

  if (activeUri) {
    return (
      <Image
        accessibilityLabel={label}
        source={{ uri: activeUri }}
        style={[styles.image, dimensionStyle, style]}
        testID={userId ? `avatar-image-${userId}` : 'avatar-image'}
      />
    );
  }

  return (
    <View
      accessibilityLabel={label}
      style={[styles.fallback, dimensionStyle, style]}
      testID={userId ? `avatar-fallback-${userId}` : 'avatar-fallback'}
    >
      <Text style={[styles.initials, { fontSize: Math.max(12, Math.round(size * 0.34)) }]}>
        {buildInitials(displayName)}
      </Text>
    </View>
  );
};

const styles = StyleSheet.create({
  fallback: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  image: {
    backgroundColor: '#E2E8F0',
    resizeMode: 'cover',
  },
  initials: {
    color: 'white',
    fontWeight: 'bold',
  },
});

Avatar.propTypes = {
  api: PropTypes.object,
  displayName: PropTypes.string,
  localUri: PropTypes.string,
  refreshKey: PropTypes.number,
  size: PropTypes.number,
  style: PropTypes.oneOfType([PropTypes.object, PropTypes.array]),
  userId: PropTypes.string,
};

export default Avatar;
