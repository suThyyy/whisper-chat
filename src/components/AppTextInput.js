import React from 'react';
import PropTypes from 'prop-types';
import { TextInput, StyleSheet } from 'react-native';

import { colors } from '../config/constants';

// Android takes unset input colors from the system theme, so dark mode gives pale text on our
// light fields.
const AppTextInput = ({ style, ...props }) => (
  <TextInput
    cursorColor={colors.primary}
    placeholderTextColor={colors.placeholder}
    {...props}
    style={[styles.text, style]}
  />
);

const styles = StyleSheet.create({
  text: {
    color: colors.text,
  },
});

AppTextInput.propTypes = {
  style: PropTypes.oneOfType([PropTypes.object, PropTypes.array, PropTypes.number]),
};

export default AppTextInput;
